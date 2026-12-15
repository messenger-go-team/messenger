package ru.tidingm.staging;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Intent;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebView;
import android.widget.Toast;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;

/** One authenticated file selected in the bundled UI; Android never receives a URL or token. */
final class AttachmentSaver {
    static final int REQUEST = 20;
    private static final int MAX_FILE = 64 * 1024 * 1024;
    private static final int MAX_CHUNK = 48 * 1024;
    private static final int MAX_PACKET = 66_000;
    private static final Set<String> TYPES = new HashSet<>(Arrays.asList(
            "image/jpeg", "image/png", "image/webp", "application/pdf", "text/plain"));
    private final Activity owner;
    private final File cache;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final ThreadPoolExecutor io = new ThreadPoolExecutor(1, 1, 0,
            TimeUnit.SECONDS, new ArrayBlockingQueue<>(8));
    private WebMessagePort port; // UI-thread only.
    private volatile long generation;
    private volatile long pickerGeneration = -1;
    private Transfer current; // Worker-thread only.

    private static final class Transfer {
        final long epoch;
        final String id, name, mime;
        final int size;
        final File file;
        final FileOutputStream staging;
        int written;
        boolean ready;
        volatile boolean valid = true;
        Runnable timeout;
        Transfer(long epoch, String id, String name, String mime, int size, File file)
                throws IOException {
            this.epoch = epoch;
            this.id = id;
            this.name = name;
            this.mime = mime;
            this.size = size;
            this.file = file;
            staging = new FileOutputStream(file);
        }
    }

    AttachmentSaver(Activity owner) {
        this.owner = owner;
        cache = new File(owner.getCacheDir(), "tiding-attachment-save-v1");
        submit(() -> {
            File[] files = cache.listFiles();
            if (files == null) return;
            long old = System.currentTimeMillis() - TimeUnit.MINUTES.toMillis(30);
            for (File file : files)
                if (file.getName().endsWith(".part") && file.lastModified() < old) file.delete();
        });
    }

    // Only called for the finished, validated bundled top-level document.
    void connect(WebView view, Uri origin) {
        disconnect();
        final long epoch = generation;
        WebMessagePort[] pair = view.createWebMessageChannel();
        port = pair[0];
        port.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
            @Override public void onMessage(WebMessagePort source, WebMessage message) {
                String data = message.getData();
                if (epoch != generation || port != source || data == null || data.length() > MAX_PACKET) return;
                submit(() -> receive(epoch, data));
            }
        });
        try {
            view.postWebMessage(new WebMessage("tiding.android-port.v1",
                    new WebMessagePort[]{pair[1]}), origin);
        } catch (IllegalStateException badPage) {
            disconnect();
        }
    }

    void disconnect() {
        generation++;
        if (port != null) {
            try { port.close(); } catch (IllegalStateException ignored) { }
            port = null;
        }
        final long cutoff = generation;
        submit(() -> { if (current != null && current.epoch < cutoff) clear(); });
    }

    private void submit(Runnable action) {
        try { io.execute(action); } catch (java.util.concurrent.RejectedExecutionException ignored) { }
    }

    private static boolean goodName(String name) {
        if (name.trim().isEmpty() || name.equals(".") || name.equals("..")
                || name.getBytes(StandardCharsets.UTF_8).length > 255) return false;
        for (int i = 0; i < name.length(); i++) {
            char c = name.charAt(i);
            if (Character.isISOControl(c) || c == '/' || c == '\\') return false;
        }
        return true;
    }

    private void receive(long epoch, String raw) {
        if (epoch != generation) return;
        String id = "";
        try {
            JSONObject json = new JSONObject(raw);
            id = json.getString("id");
            if (!id.matches("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")) return;
            String action = json.getString("action");
            if ("begin".equals(action)) {
                if (json.length() != 5 || current != null || pickerGeneration != -1) {
                    reply(epoch, id, "error"); return;
                }
                String name = json.getString("name"), mime = json.getString("mime");
                long size = json.getLong("size");
                if (!goodName(name) || !TYPES.contains(mime) || size <= 0 || size > MAX_FILE) {
                    reply(epoch, id, "error"); return;
                }
                if (!cache.isDirectory() && !cache.mkdirs()) throw new IOException("Cache unavailable");
                File file = File.createTempFile("download-", ".part", cache);
                try { current = new Transfer(epoch, id, name, mime, (int) size, file); }
                catch (IOException failure) { file.delete(); throw failure; }
                final Transfer ticket = current;
                ticket.timeout = () -> submit(() -> {
                    if (current == ticket) {
                        clear();
                        reply(ticket.epoch, ticket.id, "error");
                    }
                });
                ui.postDelayed(ticket.timeout, TimeUnit.MINUTES.toMillis(11));
                reply(epoch, id, "ok");
                return;
            }
            if (current == null || current.epoch != epoch || !current.id.equals(id)) return;
            if ("cancel".equals(action) && json.length() == 2) { clear(); return; }
            if ("chunk".equals(action) && json.length() == 3 && !current.ready) {
                String encoded = json.getString("bytes");
                if (encoded.length() > 4 * (MAX_CHUNK / 3)) throw new IOException("Oversized chunk");
                byte[] chunk = Base64.decode(encoded, Base64.NO_WRAP);
                if (chunk.length == 0 || chunk.length > MAX_CHUNK
                        || current.written + chunk.length > current.size) throw new IOException("Invalid chunk");
                current.staging.write(chunk);
                current.written += chunk.length;
                reply(epoch, id, "ok");
                return;
            }
            if ("save".equals(action) && json.length() == 2 && !current.ready
                    && current.written == current.size) {
                current.staging.close();
                current.ready = true;
                final Transfer ticket = current;
                ui.post(() -> choose(ticket));
                return;
            }
            throw new IOException("Invalid save step");
        } catch (Exception failure) {
            if (current != null && current.epoch == epoch && current.id.equals(id)) clear();
            if (!id.isEmpty()) reply(epoch, id, "error");
        }
    }

    @SuppressWarnings("deprecation")
    private void choose(Transfer ticket) {
        if (!ticket.valid || generation != ticket.epoch || owner.isFinishing() || owner.isDestroyed()) return;
        if (pickerGeneration != -1) {
            fail(ticket);
            return;
        }
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType(ticket.mime)
                .putExtra(Intent.EXTRA_TITLE, ticket.name)
                .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        pickerGeneration = ticket.epoch;
        try {
            owner.startActivityForResult(intent, REQUEST);
        } catch (RuntimeException unavailable) {
            pickerGeneration = -1;
            fail(ticket);
        }
    }

    private void fail(Transfer ticket) {
        submit(() -> { if (current == ticket) clear(); });
        reply(ticket.epoch, ticket.id, "error");
    }

    void onResult(int result, Intent data) {
        final long epoch = pickerGeneration;
        pickerGeneration = -1;
        if (epoch < 0 || epoch != generation) {
            if (result == Activity.RESULT_OK) warnIncomplete();
            return;
        }
        try {
            io.execute(() -> saveResult(epoch, result, data));
        } catch (java.util.concurrent.RejectedExecutionException released) {
            if (result == Activity.RESULT_OK) warnIncomplete();
        }
    }

    private void saveResult(long epoch, int result, Intent data) {
        Transfer ticket = current;
        if (epoch != generation || ticket == null || !ticket.valid || ticket.epoch != epoch || !ticket.ready) {
            if (result == Activity.RESULT_OK) warnIncomplete();
            return;
        }
        String status = "cancelled";
        if (result == Activity.RESULT_OK) {
            Uri uri = data == null ? null : data.getData();
            status = "error";
            if (uri != null && ContentResolver.SCHEME_CONTENT.equals(uri.getScheme())) {
                // Check cached bytes before opening a provider's output. SAF is not atomic.
                try {
                    if (generation != epoch || ticket.file.length() != ticket.size)
                        throw new IOException("Incomplete input");
                    try (FileInputStream in = new FileInputStream(ticket.file);
                            OutputStream out = owner.getContentResolver().openOutputStream(uri, "wt")) {
                        if (out == null) throw new IOException("No document stream");
                        byte[] block = new byte[32 * 1024];
                        int n, written = 0;
                        while ((n = in.read(block)) != -1) {
                            if (generation != epoch || n > ticket.size - written)
                                throw new IOException("Save reset");
                            out.write(block, 0, n);
                            written += n;
                        }
                        if (written != ticket.size) throw new IOException("Incomplete copy");
                        out.flush();
                    }
                    // Success is reported only after the SAF provider closes without an error.
                    status = "ok";
                } catch (IOException | RuntimeException failure) {
                    status = "error";
                }
            }
            if (!"ok".equals(status)) warnIncomplete();
        }
        clear();
        reply(epoch, ticket.id, status);
    }

    private void warnIncomplete() {
        // This survives a dead WebView or a stale result after Activity recreation.
        ui.post(() -> Toast.makeText(owner.getApplicationContext(),
                "Файл мог сохраниться не полностью. Проверьте его и повторите скачивание.",
                Toast.LENGTH_LONG).show());
    }

    private void reply(long epoch, String id, String status) {
        ui.post(() -> {
            if (epoch != generation || port == null) return;
            try {
                String payload = new JSONObject().put("id", id).put("status", status).toString();
                port.postMessage(new WebMessage(payload));
            } catch (Exception closed) { /* navigation invalidated the reply */ }
        });
    }

    private void clear() {
        Transfer discarded = current;
        current = null;
        if (discarded == null) return;
        discarded.valid = false;
        if (discarded.timeout != null) ui.removeCallbacks(discarded.timeout);
        try { discarded.staging.close(); } catch (IOException ignored) { }
        discarded.file.delete();
    }

    void destroy() {
        disconnect();
        ui.removeCallbacksAndMessages(null);
        io.getQueue().clear();
        submit(this::clear);
        io.shutdown();
    }
}

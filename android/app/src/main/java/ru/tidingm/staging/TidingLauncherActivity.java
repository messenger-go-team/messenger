package ru.tidingm.staging;

import android.net.Uri;
import com.google.androidbrowserhelper.trusted.LauncherActivity;

/** Opens only the staging TWA; external launch intents cannot override its URL. */
public final class TidingLauncherActivity extends LauncherActivity {
    @Override
    protected Uri getLaunchingUrl() {
        return Uri.parse(getString(R.string.tiding_start_url));
    }
}

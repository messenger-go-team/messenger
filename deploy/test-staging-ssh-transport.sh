#!/usr/bin/env bash
# Exercise the production upload verifier with a real artifact and an isolated forced SSH command.
set -Eeuo pipefail

repo=$GITHUB_REPOSITORY
sha=$GITHUB_SHA
name="web-dist-$sha-attempt-$GITHUB_RUN_ATTEMPT"
lab=$(mktemp -d "$HOME/.staging-ssh-test.XXXXXXXX")
daemon=
cleanup() {
    if [[ -n $daemon ]]; then sudo kill "$daemon" 2>/dev/null || true; fi
    rm -rf -- "$lab"
}
trap cleanup EXIT
for ((attempt=1; attempt<=10; attempt++)); do
    id=$(gh api "repos/$repo/actions/runs/$GITHUB_RUN_ID/artifacts?name=$name" \
        --jq '.artifacts | map(select(.expired == false)) | if length == 1 then .[0].id else empty end')
    if [[ $id =~ ^[0-9]+$ ]]; then break; fi
    sleep 2
done
[[ $id =~ ^[0-9]+$ ]]
gh api "repos/$repo/actions/artifacts/$id/zip" > "$lab/source.zip" 2>"$lab/download.log" ||
    { echo 'could not download the uploaded Frontend CI ZIP' >&2; exit 1; }

# Shared runner IPs may exhaust the anonymous GitHub API quota. The test
# receiver uses the runner's read-only token, stored locally and never sent via SSH.
(umask 077; printf '%s' "$GH_TOKEN" > "$lab/gh.token")
{
    printf '#!/usr/bin/env bash\nset -Eeuo pipefail\n'
    printf 'repo=%q\nsha=%q\nfrontend_run=%q\nfrontend_attempt=%q\ngo_run=%q\ngo_attempt=%q\nrelease=%q\n' \
        "$repo" "$sha" "$GITHUB_RUN_ID" "$GITHUB_RUN_ATTEMPT" "$GITHUB_RUN_ID" "$GITHUB_RUN_ATTEMPT" "$lab"
    printf 'gh_bin=%q\njq_bin=%q\n' "$(command -v gh)" "$(command -v jq)"
    printf 'die() { echo "$*" >&2; exit 1; }\n'
    cat <<'EOF'
github() {
    local path=$1
    # Use a real artifact twice to test both frames in this workflow's own run.
    # Go CI's publication is independently gated and may not have run yet.
    GH_TOKEN=$(<"$release/gh.token") "$gh_bin" api "repos/$repo/${path/staging-backend-/web-dist-}" |
        "$jq_bin" --arg path "$path" 'if ($path | contains("name=staging-backend-"))
            then .artifacts |= map(.name |= sub("^web-dist-"; "staging-backend-")) else . end'
}
EOF
    # Exercise the exact production framing and digest verifier.
    sed -n '/^receive_artifact() {/,/^prepare_backend() {/{ /^prepare_backend() {/!p; }' deploy/staging-ssh-receiver.sh
    printf '[[ $SSH_ORIGINAL_COMMAND == "deploy-bundle $sha" ]] || exit 1\nreceive_bundle\n'
} > "$lab/receiver"
chmod 0700 "$lab/receiver"
ssh-keygen -q -N '' -t ed25519 -f "$lab/host"
ssh-keygen -q -N '' -t ed25519 -f "$lab/client"
printf 'restrict,command="%s" %s\n' "$lab/receiver" "$(cat "$lab/client.pub")" > "$lab/authorized_keys"
chmod 0600 "$lab/authorized_keys"
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
cat > "$lab/sshd.conf" <<EOF
ListenAddress 127.0.0.1
Port $port
PidFile $lab/sshd.pid
HostKey $lab/host
AuthorizedKeysFile $lab/authorized_keys
AllowUsers $(id -un)
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM yes
EOF
if [[ ! -x /usr/sbin/sshd ]]; then
    sudo apt-get update
    sudo apt-get install -y openssh-server
fi
sudo mkdir -p /run/sshd
sudo /usr/sbin/sshd -t -f "$lab/sshd.conf"
sudo /usr/sbin/sshd -f "$lab/sshd.conf" -E "$lab/sshd.log"
for ((attempt=1; attempt<=30; attempt++)); do
    if [[ -s $lab/sshd.pid ]]; then
        daemon=$(<"$lab/sshd.pid")
        break
    fi
    sleep 0.1
done
if [[ ! $daemon =~ ^[0-9]+$ ]]; then
    cat "$lab/sshd.log" >&2
    exit 1
fi
printf '[127.0.0.1]:%s %s\n' "$port" "$(cut -d ' ' -f 1,2 "$lab/host.pub")" > "$lab/known_hosts"
client=(ssh -T -p "$port" -i "$lab/client" -o BatchMode=yes -o IdentitiesOnly=yes
    -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$lab/known_hosts" 127.0.0.1)
cat "$lab/source.zip" "$lab/source.zip" > "$lab/bundle"
"${client[@]}" "deploy-bundle $sha" < "$lab/bundle"
cmp "$lab/source.zip" "$lab/backend.zip"
cmp "$lab/source.zip" "$lab/web.zip"
printf junk >> "$lab/bundle"
if "${client[@]}" "deploy-bundle $sha" < "$lab/bundle"; then
    echo 'forced command accepted trailing bytes' >&2
    exit 1
fi
if "${client[@]}" "deploy-bundle $sha" < "$lab/source.zip"; then
    echo 'forced command accepted a missing archive' >&2
    exit 1
fi
echo 'PASS: Actions artifact download, exact two-archive SSH framing and independent digest checks'

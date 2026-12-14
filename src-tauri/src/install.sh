set -eu
umask 077
[ "$(uname -s)/$(uname -m)" = Linux/x86_64 ] || { echo 'AGD_ERROR: This release requires a Linux x86_64 SSH host.' >&2; exit 1; }
for command in curl tar sha256sum openssl python3 timeout; do
    command -v "$command" >/dev/null || { echo "AGD_ERROR: Install $command on this SSH host." >&2; exit 1; }
done
base="$HOME/.antigravity-desktop"
bin="$base/language_server-2.40.0"
checksum=00dfc9f2f7f4573eb7fc4c8f3f4d8e4117e135495e697985fd749a0e3fec3ece
member=Antigravity-x64/resources/bin/language_server
mkdir -p "$base"
if ! printf '%s  %s\n' "$checksum" "$bin" | sha256sum --check --status; then
    work=$(mktemp -d "$base/install.XXXXXXXX")
    trap 'rm -rf -- "$work"' EXIT HUP INT TERM
    curl -fsSL --retry 2 --connect-timeout 15 --max-time 300 -o "$work/Antigravity.tar.gz" 'https://storage.googleapis.com/antigravity-public/antigravity-hub/2.40.0-5902526466359296/linux-x64/Antigravity.tar.gz' ||
        { echo 'AGD_ERROR: Could not download Antigravity on this host.' >&2; exit 1; }
    tar -xOzf "$work/Antigravity.tar.gz" "$member" > "$work/language_server"
    printf '%s  %s\n' "$checksum" "$work/language_server" | sha256sum --check --status ||
        { echo 'AGD_ERROR: The downloaded language server failed SHA-256 verification.' >&2; exit 1; }
    chmod 700 "$work/language_server"
    mv -f -- "$work/language_server" "$bin"
    rm -rf -- "$work"
    trap - EXIT HUP INT TERM
fi
exec python3 -c "$1" "$bin" --standalone --https_server_port=0 "--csrf_token=$2" \
    --app_data_dir=antigravity-desktop --disable_telemetry --override_ide_name=antigravity \
    --subclient_type=hub --override_ide_version=2.40.0 --override_user_agent_name=antigravity \
    --api_server_url=https://generativelanguage.googleapis.com \
    --cloud_code_endpoint=https://daily-cloudcode-pa.googleapis.com

set -eu
umask 077
[ "$(uname -s)/$(uname -m)" = Linux/x86_64 ] || { echo 'AGD_ERROR: This release requires a Linux x86_64 SSH host.' >&2; exit 1; }
for command in curl sha256sum openssl python3 timeout; do
    command -v "$command" >/dev/null || { echo "AGD_ERROR: Install $command on this SSH host." >&2; exit 1; }
done
base="$HOME/.antigravity-desktop"
supervisor=$1
csrf=$2
action=$3
version=$4
latest=$5
shift 5
marker="$base/installed-version"
record_version() {
    next=$(mktemp "$base/version.XXXXXXXX")
    printf '%s\n' "$version" > "$next"
    mv -f -- "$next" "$marker"
}
record=0
if [ "$action" = launch ] && [ -z "$version" ]; then
    if [ -f "$marker" ]; then
        version=$(cat "$marker")
    elif [ -f "$base/language_server-$1" ]; then
        version=$1
        record=1
    else
        version=$latest
        record=1
    fi
fi
url=
while [ "$#" -ge 3 ]; do
    if [ "$version" = "$1" ]; then
        url=$2
        checksum=$3
        break
    fi
    shift 3
done
[ -n "$url" ] || { echo 'AGD_ERROR: The installed language server version is not supported by this app.' >&2; exit 1; }
dir="$base/versions/$version"
bin="$dir/language_server"
legacy="$base/language_server-$version"
verified() {
    [ -f "$1" ] && printf '%s  %s\n' "$checksum" "$1" | sha256sum --check --status
}
mkdir -p "$dir"
if [ "$action" = activate ]; then
    verified "$bin" || { echo 'AGD_ERROR: The staged language server failed SHA-256 verification.' >&2; exit 1; }
    record_version
    exit 0
fi
if ! verified "$bin"; then
    work=$(mktemp -d "$dir/install.XXXXXXXX")
    trap 'rm -rf -- "$work"' EXIT HUP INT TERM
    if verified "$legacy"; then
        cp -- "$legacy" "$work/language_server"
    else
        curl -fsSL --retry 2 --connect-timeout 15 --max-time 300 -o "$work/language_server" "$url" ||
            { echo 'AGD_ERROR: Could not download Antigravity on this host.' >&2; exit 1; }
    fi
    verified "$work/language_server" ||
        { echo 'AGD_ERROR: The downloaded language server failed SHA-256 verification.' >&2; exit 1; }
    chmod 700 "$work/language_server"
    mv -f -- "$work/language_server" "$bin"
    rm -rf -- "$work"
    trap - EXIT HUP INT TERM
fi
[ "$action" = launch ] || exit 0
if [ "$record" = 1 ]; then record_version; fi
printf 'AGD_VERSION: %s\n' "$version"
exec python3 -c "$supervisor" "$bin" --standalone --https_server_port=0 "--csrf_token=$csrf" \
    --app_data_dir=antigravity-desktop --disable_telemetry --override_ide_name=antigravity \
    --subclient_type=hub "--override_ide_version=$version" --override_user_agent_name=antigravity \
    --api_server_url=https://generativelanguage.googleapis.com \
    --cloud_code_endpoint=https://daily-cloudcode-pa.googleapis.com

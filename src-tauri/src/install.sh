set -eu
umask 077
[ "$(uname -s)" = Linux ] || { echo 'AGD_ERROR: Remote SSH/WSL language server currently requires a Linux host.' >&2; exit 1; }
for command in openssl python3 timeout; do
    command -v "$command" >/dev/null || { echo "AGD_ERROR: Install $command on this host." >&2; exit 1; }
done
base="$HOME/.antigravity-desktop"
supervisor=$1
csrf=$2
action=$3
version=$4
latest=$5
custom_path=$6
app_data_dir=${7:-antigravity}
proxy_via_stdin=${8:-0}
shift 8
if [ "$proxy_via_stdin" = 1 ]; then
    IFS= read -r agd_pmode || agd_pmode=
    IFS= read -r agd_purl || agd_purl=
    IFS= read -r agd_pnoproxy || agd_pnoproxy=
    unset HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy AGY_LLM_GATEWAY_PROXY_URL
    if [ "$agd_pmode" = direct ]; then
        export NO_PROXY='*' no_proxy='*'
    elif [ "$agd_pmode" = custom ] && [ -n "$agd_purl" ]; then
        export HTTP_PROXY="$agd_purl" HTTPS_PROXY="$agd_purl" ALL_PROXY="$agd_purl" \
               http_proxy="$agd_purl" https_proxy="$agd_purl" all_proxy="$agd_purl" \
               NO_PROXY="$agd_pnoproxy" no_proxy="$agd_pnoproxy"
    fi
    unset agd_pmode agd_purl agd_pnoproxy
fi
marker="$base/installed-version"
record_version() {
    mkdir -p "$base"
    next=$(mktemp "$base/version.XXXXXXXX")
    printf '%s\n' "$version" > "$next"
    mv -f -- "$next" "$marker"
}
if [ "$action" = launch ] && [ -z "$version" ] && [ -n "$custom_path" ]; then
    [ -f "$custom_path" ] || { echo "AGD_ERROR: Configured custom language server path does not exist: $custom_path" >&2; exit 1; }
    [ -x "$custom_path" ] || { echo "AGD_ERROR: Configured custom language server is not executable: $custom_path" >&2; exit 1; }
    printf 'AGD_VERSION: custom\n'
    exec python3 -c "$supervisor" "$custom_path" --standalone --headless --https_server_port=0 "--csrf_token=$csrf" \
        "--app_data_dir=$app_data_dir" --disable_telemetry --override_ide_name=antigravity \
        --subclient_type=hub "--override_ide_version=$latest" --override_user_agent_name=antigravity \
        --api_server_url=https://generativelanguage.googleapis.com \
        --cloud_code_endpoint=https://daily-cloudcode-pa.googleapis.com
fi
record=0
if [ "$action" = launch ] && [ -z "$version" ]; then
    if [ -f "$marker" ]; then
        version=$(tr -d '\r\n' < "$marker")
    elif [ -f "$base/language_server-$1" ]; then
        version=$1
        record=1
    else
        version=$latest
        record=1
    fi
fi
arch=$(uname -m)
url=
checksum=
while [ "$#" -ge 5 ]; do
    if [ "$version" = "$1" ]; then
        case "$arch" in
            x86_64|amd64)
                url=$2
                checksum=$3
                ;;
            aarch64|arm64)
                url=$4
                checksum=$5
                ;;
        esac
        break
    fi
    shift 5
done
dir="$base/versions/$version"
bin="$dir/language_server"
legacy="$base/language_server-$version"
is_imported() {
    [ -f "$dir/.source" ] && [ "$(tr -d '\r\n' < "$dir/.source")" = "imported" ] && [ -f "$bin" ]
}
if [ -n "$url" ] && ! is_imported; then
    command -v sha256sum >/dev/null || { echo 'AGD_ERROR: Install sha256sum on this host.' >&2; exit 1; }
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
            command -v curl >/dev/null || { echo 'AGD_ERROR: Install curl on this host.' >&2; exit 1; }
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
    launch_bin="$bin"
else
    if [ -f "$bin" ]; then
        launch_bin="$bin"
    elif [ -f "$legacy" ]; then
        launch_bin="$legacy"
    else
        echo "AGD_ERROR: Language server version $version is not installed on this host ($arch)." >&2
        exit 1
    fi
    if [ "$action" = activate ]; then
        record_version
        exit 0
    fi
    [ -x "$launch_bin" ] || chmod 700 "$launch_bin"
fi
[ "$action" = launch ] || exit 0
if [ "$record" = 1 ]; then record_version; fi
printf 'AGD_VERSION: %s\n' "$version"
case "$version" in
    [0-9]*.*) ide_ver="$version" ;;
    *) ide_ver="$latest" ;;
esac
exec python3 -c "$supervisor" "$launch_bin" --standalone --headless --https_server_port=0 "--csrf_token=$csrf" \
    "--app_data_dir=$app_data_dir" --disable_telemetry --override_ide_name=antigravity \
    --subclient_type=hub "--override_ide_version=$ide_ver" --override_user_agent_name=antigravity \
    --api_server_url=https://generativelanguage.googleapis.com \
    --cloud_code_endpoint=https://daily-cloudcode-pa.googleapis.com

#!/bin/sh
# Start from any directory; PDF paths remain relative to the caller.
set -eu
python_bin=${PYTHON:-python3}
if ! command -v "$python_bin" >/dev/null 2>&1; then
    if [ -z "${PYTHON:-}" ] && command -v python >/dev/null 2>&1; then
        python_bin=python
    else
        echo 'Python 3 is required; PYTHON must name one executable, not a command.' >&2
        exit 1
    fi
fi
if ! "$python_bin" -c 'import sys; sys.exit(sys.version_info.major != 3)' >/dev/null 2>&1; then
    echo 'Python 3 is required.' >&2
    exit 1
fi
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
server_path=$script_dir/server.py
port=8000
verbose=false
debug=false
pdf=
have_pdf=false
while [ "$#" -gt 0 ]; do
    case "$1" in
        --help|-h)
            echo 'Usage: sh run.sh [-v|--verbose] [-d|--debug] [--port PORT] [--] [PDF]'
            echo '  -v, --verbose  Show HTTP requests and responses.'
            echo '  -d, --debug    Also show browser rendering diagnostics in the terminal.'
            echo 'Python 3 required. Set PYTHON to select an interpreter executable.'
            exit 0 ;;
        -v|--verbose) verbose=true; shift ;;
        -d|--debug) debug=true; shift ;;
        --port)
            [ "$#" -ge 2 ] || { echo '--port requires a value' >&2; exit 2; }
            port=$2
            shift 2 ;;
        --)
            shift
            if [ "$#" -gt 0 ] && [ "$have_pdf" = false ]; then
                pdf=$1; have_pdf=true; shift
            fi
            [ "$#" -eq 0 ] || { echo 'Specify at most one PDF' >&2; exit 2; }
            break ;;
        -*) echo "Unknown option: $1 (use -- before a PDF starting with -)" >&2; exit 2 ;;
        *)
            [ "$have_pdf" = false ] || { echo 'Specify at most one PDF' >&2; exit 2; }
            pdf=$1; have_pdf=true; shift ;;
    esac
done
case $(uname -s) in
    CYGWIN*)
        runtime=$("$python_bin" -c 'import os; print(os.name)')
        if [ "$runtime" = nt ]; then path_mode=-aw; else path_mode=-au; fi
        server_path=$(cygpath "$path_mode" -- "$server_path")
        if [ "$have_pdf" = true ]; then pdf=$(cygpath "$path_mode" -- "$pdf"); fi ;;
esac
set -- "$server_path" --port "$port"
if [ "$verbose" = true ]; then set -- "$@" --verbose; fi
if [ "$debug" = true ]; then set -- "$@" --debug; fi
if [ "$have_pdf" = true ]; then set -- "$@" -- "$pdf"; fi
exec "$python_bin" "$@"

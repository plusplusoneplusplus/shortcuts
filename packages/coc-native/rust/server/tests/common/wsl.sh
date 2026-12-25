#!/bin/sh
root='<root>'
[ "$1" = -d ] && [ "$2" = Test ] && [ "$3" = --cd ] && [ "$5" = --exec ] || { echo "bad call: $*"; exit 9; }
cwd=$4; shift 5
echo "$*" | head -c 200 | tr '\n' ' ' >> "$root/calls"; echo >> "$root/calls"
case "$*" in
  *coc-probe*) [ -e "$root/broken" ] && { echo "it is broken"; exit 1; }
    printf 'home=%s\narch=x86_64\nnetwork=nat\ngit=1\ndrives=1\ninterop=1\n' "$root/home"; exit 0;;
esac
for name in $(echo "$WSLENV" | tr ':' ' '); do eval "value=\$$name"; set -- "$name=$value" "$@"; done
[ "$cwd" = "~" ] && cwd="$root/home"
cd "$cwd" && exec env -i HOME="$root/home" PATH="$PATH" "$@"

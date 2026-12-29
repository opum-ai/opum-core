# S4 with a real npm: run in a throwaway container, as a normal user, on the system's Node.js,
# whose global folder is root's. install.sh, in /i, must stop before the install.
listing() { find /usr/local/lib/node_modules /usr/local/bin | sort; }
echo "as $(id -un), npm $(command -v npm), global $(cd / && npm root -g)"
before=$(listing)
output=$(sh /i/install.sh --yes 2>&1)
code=$?
echo "$output"
[ "$code" -eq 1 ] || exit 1
[ "$before" = "$(listing)" ] || exit 1
case $output in
  *"npm can't write to its global folder:"*/usr/local/lib/node_modules*"Nothing was changed."*) ;;
  *) exit 1 ;;
esac

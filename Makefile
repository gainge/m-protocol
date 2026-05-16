.PHONY: windows clean map embed-map

# Cross-compile from WSL Linux (or any host) to windows/amd64.
# Output is placed at bin/m-protocold.exe under the repo, which on this
# checkout is /mnt/c/.../m-protocol/bin — directly accessible from Windows.
windows: embed-map
	GOOS=windows GOARCH=amd64 go build -o bin/m-protocold.exe ./cmd/m-protocold

# Refresh the embedded copy of the canonical map so the resulting binary
# carries the latest schema. Both files are committed; this target keeps
# them in sync any time you rebuild.
embed-map: internal/memmap/default.json

internal/memmap/default.json: maps/GALE01-02.json
	cp $< $@

# Regenerate maps/GALE01-02.json from the in-tree Lua source.
# Edit tools/GALE01-2.lua (the local source of truth, originally seeded from
# btt-input-history/modules/games/GALE01-2.lua) and re-run this target.
map:
	lua tools/lua-map-to-json.lua

clean:
	rm -rf bin/

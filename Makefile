.PHONY: windows clean map lookups embed-map embed-lookups embed

# Cross-compile from WSL Linux (or any host) to windows/amd64.
# Output is placed at bin/m-protocold.exe under the repo, which on this
# checkout is /mnt/c/.../m-protocol/bin — directly accessible from Windows.
windows: embed
	GOOS=windows GOARCH=amd64 go build -o bin/m-protocold.exe ./cmd/m-protocold

# Refresh the embedded copies of the canonical map and lookups so the
# resulting binary carries the latest schema. All committed files are
# kept in sync with their sources by these copy targets.
embed: embed-map embed-lookups
embed-map: internal/memmap/default.json
embed-lookups: internal/lookups/default.json

internal/memmap/default.json: maps/GALE01-02.json
	cp $< $@

internal/lookups/default.json: maps/GALE01-02.lookups.json
	cp $< $@

# Regenerate maps/GALE01-02.json from the in-tree Lua source.
# Edit tools/GALE01-2.lua (the local source of truth, originally seeded from
# btt-input-history/modules/games/GALE01-2.lua) and re-run this target.
map:
	lua tools/lua-map-to-json.lua

# Regenerate maps/GALE01-02.lookups.json from the in-tree Lua source.
# Edit tools/GALE01-2.lookups.lua and re-run this target.
lookups:
	lua tools/lua-lookups-to-json.lua

clean:
	rm -rf bin/

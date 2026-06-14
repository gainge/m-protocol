.PHONY: windows clean gen

GEN := go run ./tools/mapgen

# Cross-compile from WSL Linux (or any host) to windows/amd64.
# Output is placed at bin/m-protocold.exe under the repo, which on this
# checkout is /mnt/c/.../m-protocol/bin — directly accessible from Windows.
windows: gen
	GOOS=windows GOARCH=amd64 go build -o bin/m-protocold.exe ./cmd/m-protocold

# Regenerate the embedded map + lookups JSON from the canonical YAML sources
# in maps/. Output lands directly under internal/*/default.json which the
# Go //go:embed directives pick up at compile time. The JSON is not checked
# in — `make gen` is required before any `go build`.
gen: internal/memmap/default.json internal/lookups/default.json internal/assets/data/manifest.json

internal/memmap/default.json: maps/GALE01-02.yaml tools/mapgen/main.go
	$(GEN) -kind=map     -in=$< -out=$@

internal/lookups/default.json: maps/GALE01-02.lookups.yaml tools/mapgen/main.go
	$(GEN) -kind=lookups -in=$< -out=$@

# Assets embed both the generated manifest and the PNG trees it indexes.
# //go:embed can't reach the canonical assets/ at repo root, so the trees are
# copied alongside the manifest under internal/assets/data/ (gitignored).
internal/assets/data/manifest.json: maps/GALE01-02.assets.yaml tools/mapgen/main.go $(wildcard assets/stocks/*.png) $(wildcard assets/series/*.png)
	mkdir -p internal/assets/data
	rm -rf internal/assets/data/stocks internal/assets/data/series
	cp -r assets/stocks assets/series internal/assets/data/
	$(GEN) -kind=assets  -in=$< -out=$@

clean:
	rm -rf bin/ internal/memmap/default.json internal/lookups/default.json internal/assets/data

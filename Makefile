.PHONY: build test check provider-test
build:
	cd minimal && cargo build --locked
test: build
	cd minimal && cargo test --locked
	cd minimal && python3 tests/contract.py
	cd minimal && python3 tests/entry.py
check: test
	cd minimal && cargo fmt --check
	cd minimal && cargo clippy --locked --all-targets -- -D warnings
	cd minimal && cargo tree --locked -e normal,build --prefix none > target/packages.txt
	! grep -Ei '^(tiktools|ttl-|tiktok)' minimal/target/packages.txt
provider-test:
	cd minimal/providers && cargo test --locked

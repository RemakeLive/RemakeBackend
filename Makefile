.PHONY: build test check hosted-check provider-test sqld-test gateway-test
MODE ?= sqlite
ifeq ($(MODE),hosted)
FLAGS := --no-default-features --features hosted
else ifneq ($(MODE),sqlite)
$(error choose MODE=sqlite or MODE=hosted)
endif
build:
	cd minimal && cargo build --locked$(if $(FLAGS), $(FLAGS))
test: build
ifeq ($(MODE),hosted)
	bash deploy/railway-web/test-config.sh
	bash deploy/railway-web/test-supervise.sh
	bash deploy/railway-web/test-turso.sh
	python3 deploy/railway-web/test-grant-supporter.py
endif
	cd minimal && cargo test --locked$(if $(FLAGS), $(FLAGS))
	cd minimal && python3 tests/contract.py
	cd minimal && python3 tests/entry.py
	cd minimal && python3 tests/modes.py $(MODE)
	cd minimal && python3 tests/web.py $(MODE)
check: test
	cd minimal && cargo fmt --check
	cd minimal && cargo clippy --locked$(if $(FLAGS), $(FLAGS)) --all-targets -- -D warnings
	cd minimal && cargo tree --locked$(if $(FLAGS), $(FLAGS)) -e normal,build --prefix none > target/packages.txt
	! grep -Ei '^(tiktools|ttl-|tiktok)' minimal/target/packages.txt
ifeq ($(MODE),hosted)
	cd minimal && cargo test --locked --no-default-features --features tiktok-live --bin minimal-cloud live::
	cd minimal && cargo clippy --locked --no-default-features --features tiktok-live --all-targets -- -D warnings
endif
hosted-check:
	$(MAKE) check MODE=hosted
provider-test:
	cd minimal/providers && cargo test --locked

sqld-test:
	$(MAKE) build MODE=hosted
	cd minimal && python3 tests/sqld.py "$(SQLD)"
	cd minimal && python3 tests/sqld.py "$(SQLD)" runtime

gateway-test:
	cd minimal && python3 tests/gateway.py

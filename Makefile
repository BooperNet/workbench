GATEWAY_IMAGE := localhost/boopernet-wb-gateway:latest

.PHONY: build test test-gateway test-wb

build:
	bin/wb build

# Both suites run in the gateway image (Python + mitmproxy, no host deps).
test: test-gateway test-wb

test-gateway:
	podman build -q -t $(GATEWAY_IMAGE) gateway >/dev/null
	podman run --rm --read-only --tmpfs /tmp --entrypoint python3 $(GATEWAY_IMAGE) \
	  -m unittest test_gateway test_agent_api test_github_guard test_leak_check

test-wb:
	podman run --rm --read-only --tmpfs /tmp -v "$(CURDIR)":/src:ro -w /src \
	  -e PYTHONDONTWRITEBYTECODE=1 --entrypoint python3 $(GATEWAY_IMAGE) \
	  -m unittest discover -s tests

GATEWAY_IMAGE := localhost/boopernet-wb-gateway:latest

WORKBENCH_IMAGE := localhost/boopernet-workbench:latest

.PHONY: build test test-gateway test-wb test-scripts

build:
	bin/wb build

# The first two run in the gateway image (Python + mitmproxy, no host deps).
# test-scripts needs bash, git and jq, so it runs in the workbench image, and
# fails if any of its tests are skipped. Run `make build` first.
test: test-gateway test-wb test-scripts

test-gateway:
	podman build -q -t $(GATEWAY_IMAGE) gateway >/dev/null
	podman run --rm --read-only --tmpfs /tmp --entrypoint python3 $(GATEWAY_IMAGE) \
	  -m unittest test_gateway test_agent_api test_github_guard test_lab_guard test_leak_check test_preview test_usage_ceiling

test-wb:
	podman run --rm --read-only --tmpfs /tmp -v "$(CURDIR)":/src:ro -w /src \
	  -e PYTHONDONTWRITEBYTECODE=1 --entrypoint python3 $(GATEWAY_IMAGE) \
	  -m unittest discover -s tests

test-scripts:
	podman run --rm --network none --read-only --tmpfs /tmp -v "$(CURDIR)":/src:ro -w /src \
	  -e PYTHONDONTWRITEBYTECODE=1 --entrypoint python3 $(WORKBENCH_IMAGE) -c \
	  "import sys, unittest; sys.path.insert(0, 'tests'); \
	  r = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromName('test_wb.Checkouts')); \
	  sys.exit(not r.wasSuccessful() or bool(r.skipped) or not r.testsRun)"

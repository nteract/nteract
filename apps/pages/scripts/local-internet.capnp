# The outbound network for Pages on a local workerd (scripts/local-workerd.mjs).
# Local development and tests only: "private" lets the Worker's fetch() reach
# loopback, where the local OIDC issuer and the test fixtures listen. It also
# reaches every other private address, so never deploy with it.
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    ( name = "internet",
      network = (
        allow = ["public", "private"],
        tlsOptions = (trustBrowserCas = true)
      )
    ),
  ],
);

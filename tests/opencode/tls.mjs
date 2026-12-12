import { getCACertificates, setDefaultCACertificates } from "node:tls";

// Each test file runs in its own Node test process. Trust only its disposable
// fixture CAs for in-process calls; subprocesses use NODE_EXTRA_CA_CERTS.
export function trustFixtureAuthorities(t, ...authorities) {
  const previous = getCACertificates("default");
  setDefaultCACertificates(authorities.map((authority) => authority.toString("utf8")));
  t.after(() => setDefaultCACertificates(previous));
}

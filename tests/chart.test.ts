import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { parseRuntimeConfig } from "../src/adapters/config/runtime-config.js";
import { LOG_LEVELS, loadConfig } from "../src/config.js";

// What the chart's files say about the metrics port, the address of the traces and the settings. A chart without the scrape
// annotations, the port name, the NetworkPolicy rule or a variable still lints and renders; Prometheus then scrapes nothing
// and the traces go nowhere, without a word.

const chart = (path: string): string => readFileSync(new URL(`../helm/${path}`, import.meta.url), "utf8");

interface Values {
  service: { port: number };
  metrics: { port: number };
  tracing: { endpoint: string };
  podAnnotations: Record<string, string>;
  env: Record<string, string>;
  runtime: Record<string, string>;
  networkPolicy: {
    enabled: boolean;
    metrics: { namespace: string };
    egress: { apps: { name: string; ports: number[] }[]; traces: { namespace: string; port: number }; internet: boolean };
  };
  probes: { readiness: { timeoutSeconds: number } };
}

interface Schema {
  required?: string[];
  additionalProperties?: boolean;
  minimum?: number;
  maximum?: number;
  pattern?: string;
  enum?: string[];
  propertyNames?: { not?: { pattern?: string; enum?: string[] } };
  properties?: Record<string, Schema>;
}

const values = parse(chart("values.yaml")) as Values;
const schema = JSON.parse(chart("values.schema.json")) as Schema;
const property = (...path: string[]): Schema => path.reduce<Schema>((node, key) => node.properties?.[key] ?? {}, schema);
const deployment = chart("templates/deployment.yaml");
const configmap = chart("templates/configmap.yaml");

/** The ingress rules of the policy template: the text from each "- from:" to the next. */
const [incoming = "", outgoing = ""] = chart("templates/networkpolicy.yaml").split(/^ {2}egress:$/m);
const rules = incoming.split(/^ {4}- from:\n/m).slice(1);
const ruleFor = (port: string): string => rules.find((rule) => new RegExp(`^ {8}- port: ${port}$`, "m").test(rule)) ?? "";

describe("the metrics port of the Pod", () => {
  it("defaults to 9464, away from the API port", () => {
    expect(values.metrics.port).toBe(9464);
    expect(values.service.port).not.toBe(values.metrics.port);
  });

  it("is the container port named metrics, taken from metrics.port", () => {
    expect(deployment).toMatch(/^ {12}- name: metrics\n {14}containerPort: \{\{ \.Values\.metrics\.port \}\}$/m);
  });

  it("is told to Prometheus by three annotations on the Pod, before any of podAnnotations", () => {
    const annotations = /^ {6}annotations:\n((?: {8}.*\n)+)/m.exec(deployment)?.[1] ?? "";
    expect(annotations).toContain('prometheus.io/scrape: "true"\n');
    expect(annotations).toContain("prometheus.io/port: {{ .Values.metrics.port | quote }}\n");
    expect(annotations).toContain("prometheus.io/path: /metrics\n");
    expect(annotations.indexOf("prometheus.io/path")).toBeLessThan(annotations.indexOf("{{- with .Values.podAnnotations }}"));
    expect(values.podAnnotations).toEqual({});
  });

  it("reaches the service as METRICS_PORT from the same value, never through env", () => {
    expect(configmap).toMatch(/^ {2}METRICS_PORT: \{\{ \.Values\.metrics\.port \| quote \}\}$/m);
    expect(Object.keys(values.env)).not.toContain("METRICS_PORT");
    expect(property("env").propertyNames?.not?.enum).toEqual(expect.arrayContaining(["PORT", "METRICS_PORT"]));
  });

  it("stops the rendering when it is the API port", () => {
    expect(configmap).toMatch(/^\{\{- if eq \(int \.Values\.metrics\.port\) \(int \.Values\.service\.port\) \}\}\n\{\{- fail "/);
  });

  it("is no port of the Service, which has http alone", () => {
    const ports = chart("templates/service.yaml").split(/^ {2}ports:\n/m)[1] ?? "";
    expect([...ports.matchAll(/^ {4}- name: (\S+)$/gm)].map((match) => match[1])).toEqual(["http"]);
  });
});

describe("the address of the traces", () => {
  it("is empty by default, and becomes OTEL_EXPORTER_OTLP_ENDPOINT only when it is not", () => {
    expect(values.tracing).toEqual({ endpoint: "" });
    expect(configmap).toMatch(/^ {2}\{\{- with \.Values\.tracing\.endpoint \}\}\n {2}OTEL_EXPORTER_OTLP_ENDPOINT: \{\{ \. \| quote \}\}\n {2}\{\{- end \}\}$/m);
  });

  it("is an http or https URL without credentials, which the ConfigMap would show, and never set through env", () => {
    const endpoint = new RegExp(property("tracing", "endpoint").pattern ?? "$^");
    for (const url of ["", "http://tempo.monitoring:4318", "https://traces.example/otlp"]) expect(endpoint.test(url), url).toBe(true);
    for (const url of ["tempo:4318", "grpc://tempo:4317", "https://user:password@traces.example", "http://tempo:4318 "]) expect(endpoint.test(url), url).toBe(false);
    expect(property("env").propertyNames?.not?.enum).toEqual(expect.arrayContaining(["OTEL_EXPORTER_OTLP_ENDPOINT", "SERVICE_VERSION"]));
  });
});

describe("the Secret", () => {
  const code = deployment.replace(/^\s*#.*\n/gm, "");

  it("reaches the service as files and never as environment variables", () => {
    expect(code).not.toMatch(/secretRef|secretKeyRef/);
    expect(code).toContain("- name: app-secrets\n          secret:\n            secretName: {{ .Values.existingSecret }}\n            optional: true\n            defaultMode: 0400\n");
    expect(parse(chart("values.yaml"))).toMatchObject({ existingSecret: "payments-env" });
  });

  it("is mounted read-only in the directory that SECRETS_DIR names, which env cannot change", () => {
    expect(code).toContain("- name: app-secrets\n              mountPath: /run/secrets/app\n              readOnly: true\n");
    expect(code).toContain("- name: SECRETS_DIR\n              value: /run/secrets/app\n");
    expect(property("env").propertyNames?.not?.enum).toEqual(expect.arrayContaining(["DATABASE_URL", "PROVIDER_API_KEY", "WEBHOOK_SECRET", "KEYCLOAK_CLIENT_SECRET", "SECRETS_DIR"]));
  });

  it("can be read by the user of the service through its group alone", () => {
    expect(code).toMatch(/runAsUser: 1000\n\s+runAsGroup: 1000\n\s+fsGroup: 1000\n/);
  });
});

describe("the NetworkPolicy", () => {
  it("limits who comes in and where the service goes, and leaves out the smoke test, which asks the Service from outside", () => {
    expect(incoming).toMatch(/^ {2}policyTypes: \["Ingress", "Egress"\]$/m);
    expect(incoming).toContain("{ key: app.kubernetes.io/component, operator: NotIn, values: [smoke-test] }");
  });

  it("opens the way to every address in the settings, and to DNS", () => {
    const { apps, traces, internet } = values.networkPolicy.egress;
    const allowed = new Set(apps.flatMap(({ name, ports }) => ports.map((port) => `${name}:${port}`)));
    // The headless Service of the gRPC port stands for the Pods of trading.
    const called = ["NATS_URL", "AUTH_JWKS_URL", "KEYCLOAK_TOKEN_URL", "PROVIDER_BASE_URL", "TRADING_BASE_URL", "TRADING_GRPC_URL"].map((name) =>
      /([a-z-]+?)(?:-grpc)?:(\d+)/.exec(values.env[name]!.replace(/^[a-z]+:\/+/, ""))!.slice(1).join(":"),
    );
    // DATABASE_URL is a secret; its host is the Service postgres.
    expect(new Set(["postgres:5432", ...called])).toEqual(allowed);
    expect(traces).toEqual({ namespace: "monitoring", port: 4318 });
    expect(internet).toBe(values.env["EXCHANGE_RATE_API_URL"]?.startsWith("https://"));
    expect(outgoing).toContain("kubernetes.io/metadata.name: kube-system");
  });

  it("keeps private addresses and the machine's metadata out of what the internet rule allows", () => {
    expect(outgoing).toContain('except: ["10.0.0.0/8", "100.64.0.0/10", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16"]');
  });

  it("is off by default and names monitoring as the namespace that scrapes", () => {
    expect(values.networkPolicy).toMatchObject({ enabled: false, metrics: { namespace: "monitoring" } });
  });

  it("opens the metrics port to that namespace, whatever Pod of it asks", () => {
    const rule = ruleFor("metrics");
    expect(rule).toContain("kubernetes.io/metadata.name: {{ .Values.networkPolicy.metrics.namespace | quote }}");
    expect(rule).not.toContain("podSelector");
    expect(rule).not.toContain("port: http");
  });

  it("keeps the HTTP port to the gateway, the provider and the smoke test, in a rule without the metrics port", () => {
    const rule = ruleFor("http");
    expect(rule).toContain(".Values.networkPolicy.gatewayPodLabels");
    expect(rule).toContain(".Values.networkPolicy.providerPodLabels");
    expect(rule).toContain("app.kubernetes.io/component: smoke-test");
    expect(rule).not.toContain("port: metrics");
    expect(rule).not.toContain("networkPolicy.metrics");
    expect(rules).toHaveLength(2);
  });
});

describe("the probes", () => {
  it("give readiness longer than its look at the database may take", () => {
    expect(values.probes.readiness.timeoutSeconds * 1000).toBeGreaterThan(3000);
    expect(deployment).toContain("timeoutSeconds: {{ .Values.probes.readiness.timeoutSeconds }}");
  });
});

describe("the limits of the service", () => {
  it("are in the chart and in the README under the names and with the defaults of src/config.ts", () => {
    const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
    const found = [...read("src/config.ts").matchAll(/integer\("((?:OUTGOING|MAX|DATABASE)_[A-Z_]+|[A-Z]+_TIMEOUT_MS)", ([\d_]+)/g)];
    const names = found.map(([, name, fallback]) => [name ?? "", fallback?.replaceAll("_", "")] as const);

    expect(names.length).toBeGreaterThanOrEqual(12);
    for (const [name, fallback] of names) {
      expect(values.env[name], `${name} in the chart`).toBe(fallback);
      expect(read("README.md"), `${name} in the README`).toContain(`\`${name}\``);
    }
  });
});

describe("the runtime keys", () => {
  it("have the names and values the service reads, and the service knows no other", () => {
    expect(parseRuntimeConfig(JSON.stringify(values.runtime), LOG_LEVELS)).toEqual({ values: { forcePayoutFailure: false, logLevel: "info" }, problems: [], invalidKeys: [] });
    expect(property("runtime").additionalProperties).toBe(false);
    expect(Object.keys(property("runtime").properties ?? {}).sort()).toEqual(Object.keys(values.runtime).sort());
    expect(property("runtime", "LOG_LEVEL").enum).toEqual([...LOG_LEVELS]);
  });

  it("are never set through env, which would win over the file and hold them for good", () => {
    expect(property("env").propertyNames?.not?.enum).toEqual(expect.arrayContaining(Object.keys(values.runtime)));
    for (const file of ["values.yaml", "values-dev.yaml", "values-prod.yaml"]) {
      const { env = {} } = parse(chart(file)) as { env?: Record<string, string> };
      expect(Object.keys(env).filter((key) => key in values.runtime), file).toEqual([]);
    }
  });

  it("are texts, the only thing a parameter from outside the chart can be", () => {
    expect(property("runtime", "FORCE_PAYOUT_FAILURE")).toEqual({ type: "string", enum: ["true", "false"] });
    expect(Object.values(values.runtime).every((value) => typeof value === "string")).toBe(true);
  });
});

describe("the debit at trading", () => {
  it("goes over gRPC to every Pod of trading, with the REST address at hand for the switch back", () => {
    // The Service trading has one address for all Pods, which gRPC would connect to once.
    expect(values.env).toMatchObject({
      TRADING_DEBIT_TRANSPORT: "grpc",
      TRADING_GRPC_URL: "dns:///trading-grpc:8082",
      TRADING_BASE_URL: "http://trading:8081",
    });
  });

  it("takes only the transports and addresses the service starts with", () => {
    expect(property("env", "TRADING_DEBIT_TRANSPORT").enum).toEqual(["grpc", "rest"]);

    const pattern = new RegExp(property("env", "TRADING_GRPC_URL").pattern ?? "$^");
    const secrets = { DATABASE_URL: "postgres://db/payments", PROVIDER_API_KEY: "key", WEBHOOK_SECRET: "secret", KEYCLOAK_CLIENT_SECRET: "secret" };
    const start = (address: string) => () => loadConfig({ ...values.env, ...secrets, TRADING_GRPC_URL: address });
    for (const address of [values.env["TRADING_GRPC_URL"] ?? "", "trading:8082"]) {
      expect(pattern.test(address), address).toBe(true);
      expect(start(address), address).not.toThrow();
    }
    for (const address of ["http://trading:8082", "dns://trading:8082", "trading", ""]) {
      expect(pattern.test(address), address).toBe(false);
      expect(start(address), address).toThrow("TRADING_GRPC_URL");
    }
  });
});

describe("values.schema.json", () => {
  it("requires metrics.port, a port number and nothing beside it", () => {
    expect(schema.required).toContain("metrics");
    expect(property("metrics")).toMatchObject({ additionalProperties: false, required: ["port"] });
    expect(property("metrics", "port")).toMatchObject({ minimum: 1, maximum: 65535 });
  });

  it("takes only a namespace name for the namespace that scrapes", () => {
    const pattern = new RegExp(property("networkPolicy", "metrics", "namespace").pattern ?? "$^");
    for (const name of ["monitoring", "prometheus-2", "m"]) expect(pattern.test(name), name).toBe(true);
    for (const name of ["", "Monitoring", "moni_toring", "-monitoring", "monitoring-", "ops/monitoring", "m".repeat(64)]) expect(pattern.test(name), name).toBe(false);
  });

  it("refuses prometheus.io annotations among podAnnotations: they would repeat the chart's own keys", () => {
    const refused = new RegExp(property("podAnnotations").propertyNames?.not?.pattern ?? "$^");
    for (const key of ["prometheus.io/scrape", "prometheus.io/port", "prometheus.io/path"]) expect(refused.test(key), key).toBe(true);
    for (const key of ["checksum/app-env", "example.org/prometheus.io/port", "team.example/owner"]) expect(refused.test(key), key).toBe(false);
  });
});

describe("the canary", () => {
  const canary = chart("templates/canary.yaml");
  const helpers = chart("templates/_helpers.tpl");
  const helper = (called: string): string => helpers.split(`{{- define "payments.${called}" -}}\n`)[1]?.split("\n{{- end -}}")[0] ?? "";

  it("is off unless the repository deployments turns it on, since only Argo CD removes it again", () => {
    expect(parse(chart("values.yaml"))).toMatchObject({ canary: { enabled: false, seconds: 60 } });
    expect(parse(chart("values-prod.yaml"))).not.toHaveProperty("canary");
  });

  it("comes before everything else of the version, its ConfigMaps first, and goes when the version is in", () => {
    expect(helper("canaryHook")).toContain("argocd.argoproj.io/hook: Sync\n");
    expect(helper("canaryHook")).toContain("argocd.argoproj.io/hook-delete-policy: BeforeHookCreation,HookSucceeded");
    expect(canary).toContain('set $map.metadata "annotations" (include "payments.canaryHook" "-2" | fromYaml)');
    expect(canary).toContain('set $deployment.metadata "annotations" (include "payments.canaryHook" "-1" | fromYaml)');
  });

  it("gets requests through the Service, but is no Pod of the Deployment", () => {
    expect(canary).toContain('set $deployment.spec.selector.matchLabels "track" "canary"');
    expect(canary).toContain('set $deployment.spec.template.metadata.labels "track" "canary"');
    expect(helper("selectorLabels")).not.toBe("");
    expect(helper("selectorLabels")).not.toContain("track");
  });

  it("is judged by what the smoke test after the deploy asks", () => {
    expect(helper("smokeTest")).toContain("HTTP/1.1 401");
    for (const template of [canary, chart("templates/tests/smoke-test.yaml")]) expect(template).toContain('include "payments.smokeTest" .');
  });

  it("does not count the 503 of a feature flag that is off, or the version that repairs what was switched off could not get in", () => {
    const awk = /awk '([^']+)'/.exec(canary)![1]!;
    const metrics = [
      'http_requests_total{method="GET",route="/health/ready",status_code="200"} 52',
      'http_requests_total{method="POST",route="/v1/deposits",status_code="503"} 6',
      'flag_refusals_total{flag="deposits"} 5',
      'flag_refusals_total{flag="withdrawals"} 0',
    ].join("\n");
    expect(execFileSync("awk", [awk], { input: metrics, encoding: "utf8" }).trim()).toBe("58 1");
  });

  it("leaves the Pod beside it its database connections", () => {
    expect(canary).toContain('set $map.data "DATABASE_POOL_MAX" "2"');
  });
});

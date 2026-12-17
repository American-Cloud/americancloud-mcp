/**
 * Rules for each tool in the manifest, and for the annotations that the
 * server registers from it. A client uses the annotations to decide when to
 * ask the user before a call. The MCP default for a tool that is not
 * read-only is "destructive", so the server must always state the value.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { AmericancloudApiClient } from "@americancloud/sdk";
import { ALL_TOOLS } from "../src/manifest.js";
import { buildServer, type ServerOptions } from "../src/server.js";

test("every tool has a title and a name of 64 characters or fewer", () => {
  for (const t of ALL_TOOLS) {
    assert.ok(t.title.trim().length > 0, `${t.name} has a title`);
    assert.ok(t.name.length <= 64, `${t.name} is 64 characters or fewer`);
  }
});

test("a read-only tool is never marked destructive", () => {
  for (const t of ALL_TOOLS) {
    if (t.readOnly) assert.notEqual(t.destructive, true, `${t.name}`);
  }
});

/**
 * The tools whose answer holds a secret. The API needs the manage permission
 * for each of them. Change this list only together with the API guards.
 */
const SECRET_TOOLS = [
  "get_kubernetes_cluster_config",
  "get_object_storage_keys",
  "list_object_storage_access_keys",
  "get_database_connection",
  "get_database_backup_repo",
];

test("only the known secret tools have the secret flag, and each is read-only", () => {
  const flagged = ALL_TOOLS.filter((t) => t.secret).map((t) => t.name);
  assert.deepEqual(new Set(flagged), new Set(SECRET_TOOLS));
  for (const t of ALL_TOOLS) {
    if (t.secret) assert.equal(t.readOnly, true, `${t.name} has the secret flag, so it is read-only`);
  }
});

async function listTools(opts: ServerOptions): Promise<Tool[]> {
  const server = buildServer(opts);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const answer = new Promise<{ result: { tools: Tool[] } }>((resolve) => {
    clientSide.onmessage = (m) => resolve(m as unknown as { result: { tools: Tool[] } });
  });
  await clientSide.start();
  await clientSide.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const { result } = await answer;
  await server.close();
  return result.tools;
}

test("every registered tool states readOnlyHint, and destructiveHint when it writes", async () => {
  const client = new AmericancloudApiClient({ token: "rules-dummy" });
  const builds: ServerOptions[] = [
    {
      mode: "stdio",
      clientSource: { kind: "fixed", client },
      credential: "api-token",
      services: "all",
      readOnly: false,
    },
    { mode: "hosted", clientSource: { kind: "request" } },
  ];
  for (const opts of builds) {
    const tools = await listTools(opts);
    assert.equal(tools.length, ALL_TOOLS.length + 1, `${opts.mode}: all tools and get_server_info`);
    for (const t of tools) {
      assert.ok(t.title, `${opts.mode}: ${t.name} has a title`);
      assert.equal(t.annotations?.title, t.title, `${opts.mode}: ${t.name} annotations.title`);
      assert.equal(typeof t.annotations?.readOnlyHint, "boolean", `${opts.mode}: ${t.name} readOnlyHint`);
      if (t.annotations?.readOnlyHint === false) {
        assert.equal(
          typeof t.annotations?.destructiveHint,
          "boolean",
          `${opts.mode}: ${t.name} destructiveHint`,
        );
      }
    }
  }
});

/**
 * A directory reads the input schema of each tool and refuses a parameter
 * that has no type. `z.any()` and `z.unknown()` give such a parameter.
 */
test("every parameter of every registered tool states a type", async () => {
  const tools = await listTools({ mode: "hosted", clientSource: { kind: "request" } });
  const untyped: string[] = [];
  const visit = (schema: unknown, path: string): void => {
    if (typeof schema !== "object" || schema === null) return;
    const s = schema as Record<string, unknown>;
    const typed =
      "type" in s || "enum" in s || "const" in s || "$ref" in s || "anyOf" in s || "oneOf" in s || "allOf" in s;
    if (!typed) untyped.push(path);
    const props = s.properties as Record<string, unknown> | undefined;
    for (const [k, v] of Object.entries(props ?? {})) visit(v, `${path}.${k}`);
    if (s.items) visit(s.items, `${path}[]`);
    for (const key of ["anyOf", "oneOf", "allOf"]) {
      for (const [i, v] of ((s[key] as unknown[]) ?? []).entries()) visit(v, `${path}<${key}${i}>`);
    }
  };
  for (const t of tools) {
    const props = (t.inputSchema.properties ?? {}) as Record<string, unknown>;
    for (const [k, v] of Object.entries(props)) visit(v, `${t.name}.${k}`);
  }
  assert.deepEqual(untyped, [], "parameters with no type");
});

test("stdio: a secret tool registers only with --allow-writes, and keeps readOnlyHint true", async () => {
  const client = new AmericancloudApiClient({ token: "rules-dummy" });
  const base = {
    mode: "stdio",
    clientSource: { kind: "fixed", client },
    credential: "api-token",
    services: "all",
  } as const;
  const readOnlyNames = new Set((await listTools({ ...base, readOnly: true })).map((t) => t.name));
  const writeTools = await listTools({ ...base, readOnly: false });
  const secrets = ALL_TOOLS.filter((t) => t.secret);
  assert.ok(secrets.length > 0, "the manifest has secret tools");
  for (const def of secrets) {
    assert.equal(readOnlyNames.has(def.name), false, `${def.name} is absent in the read-only default`);
    const listed = writeTools.find((t) => t.name === def.name);
    assert.ok(listed, `${def.name} is present with --allow-writes`);
    assert.equal(listed.annotations?.readOnlyHint, true, `${def.name} keeps readOnlyHint true`);
  }
  // The read-only default shows every other read-only tool.
  const expected = new Set([
    "get_server_info",
    ...ALL_TOOLS.filter((t) => t.readOnly && !t.secret).map((t) => t.name),
  ]);
  assert.deepEqual(readOnlyNames, expected, "the read-only default shows the read tools that hold no secret");
});

/**
 * MCP 2025-11-25 defines `destructiveHint: false` as "only additive updates".
 * A write tool that changes or removes a thing that exists must therefore say
 * true. These name prefixes always change or remove a thing.
 */
const CHANGING_PREFIXES = [
  "update_",
  "replace_",
  "modify_",
  "stop_",
  "start_",
  "power_",
  "detach_",
  "remove_",
  "disable_",
  "reset_",
  "scale_",
  "resize_",
  "upgrade_",
  "change_",
  "set_",
  "delete_",
  "cancel_",
  "revert_",
  "reinstall_",
  "restart_",
  "release_",
];

/** An additive tool makes a new thing or a new link. Its name starts with one of these. */
const ADDITIVE_PREFIXES = ["create_", "reserve_", "assign_", "attach_", "trigger_"];

test("destructiveHint is true for each write tool that is not additive, and the names agree", async () => {
  const client = new AmericancloudApiClient({ token: "rules-dummy" });
  const tools = await listTools({
    mode: "stdio",
    clientSource: { kind: "fixed", client },
    credential: "api-token",
    services: "all",
    readOnly: false,
  });
  const byName = new Map(ALL_TOOLS.map((t) => [t.name, t]));
  for (const t of tools) {
    const def = byName.get(t.name);
    if (!def) continue; // get_server_info
    const hint = t.annotations?.destructiveHint;
    if (def.readOnly) {
      assert.equal(hint, false, `${t.name} is read-only, so destructiveHint is false`);
      assert.notEqual(def.additive, true, `${t.name} is read-only, so it is not additive`);
      continue;
    }
    assert.equal(hint, def.additive !== true, `${t.name}: destructiveHint follows the additive flag`);
    if (CHANGING_PREFIXES.some((p) => t.name.startsWith(p))) {
      assert.equal(hint, true, `${t.name} changes or removes a thing, so destructiveHint is true`);
    }
    if (def.additive) {
      assert.ok(
        ADDITIVE_PREFIXES.some((p) => t.name.startsWith(p)),
        `${t.name} is additive, so its name starts with ${ADDITIVE_PREFIXES.join(", ")}`,
      );
      assert.notEqual(def.destructive, true, `${t.name} is additive, so it is not destructive`);
    }
  }
});

/** Send `initialize` to a server and return its instructions. */
async function serverInstructions(opts: ServerOptions): Promise<string> {
  const server = buildServer(opts);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const answer = new Promise<{ result: { instructions?: string } }>((resolve) => {
    clientSide.onmessage = (m) => resolve(m as unknown as { result: { instructions?: string } });
  });
  await clientSide.start();
  await clientSide.send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "rules", version: "0" } },
  });
  const { result } = await answer;
  await server.close();
  return result.instructions ?? "";
}

/** Each `description` in a JSON schema, at each level. */
function schemaText(schema: unknown, texts: string[]): void {
  if (Array.isArray(schema)) {
    for (const v of schema) schemaText(v, texts);
    return;
  }
  if (typeof schema !== "object" || schema === null) return;
  const s = schema as Record<string, unknown>;
  // A string is not a schema, so the walk skips it. An argument named
  // "description" is an object here, and the walk reads it.
  if (typeof s.description === "string") texts.push(s.description);
  for (const v of Object.values(s)) schemaText(v, texts);
}

/**
 * A text that names a tool must name a tool that exists. The test reads the
 * description of each tool, the description of each argument at each level,
 * and the instructions of both server modes. A word is a tool name when its
 * first part is the first part of a tool name, for example "get_" or
 * "list_".
 */
test("each tool name in a description is a registered tool", async () => {
  const names = new Set([...ALL_TOOLS.map((t) => t.name), "get_server_info"]);
  const verbs = new Set([...names].map((n) => n.split("_")[0]));
  const unknown: string[] = [];
  const check = (where: string, text: string): void => {
    for (const [word] of text.matchAll(/\b[a-z]+(?:_[a-z0-9]+)+\b/g)) {
      if (verbs.has(word.split("_")[0]!) && !names.has(word)) unknown.push(`${where} -> ${word}`);
    }
  };
  const tools = await listTools({ mode: "hosted", clientSource: { kind: "request" } });
  assert.equal(tools.length, ALL_TOOLS.length + 1, "the hosted server lists all tools");
  for (const t of tools) {
    const texts: string[] = [];
    schemaText(t.inputSchema, texts);
    check(t.name, t.description ?? "");
    for (const text of texts) check(`${t.name} (argument)`, text);
  }
  const client = new AmericancloudApiClient({ token: "rules-dummy" });
  const stdio: ServerOptions = {
    mode: "stdio",
    clientSource: { kind: "fixed", client },
    credential: "api-token",
    services: "all",
    readOnly: true,
  };
  for (const opts of [stdio, { mode: "hosted", clientSource: { kind: "request" } } as const]) {
    const instructions = await serverInstructions(opts);
    assert.ok(instructions.length > 0, `${opts.mode}: the server has instructions`);
    check(`${opts.mode} instructions`, instructions);
  }
  assert.deepEqual(unknown, [], "descriptions that name a tool that does not exist");
});

/**
 * Each of these tools has a result that the user does not expect from its
 * name. The description must tell the model about the result, so that the
 * model does not do the opposite of the request of the user.
 */
const REQUIRED_DESCRIPTION_FACTS: Record<string, RegExp[]> = {
  // A rule does the opposite of the default egress policy of the network.
  // The action field of the response tells what the rule does. A network can
  // have no policy value; then the model tells the user that the effect is
  // not known, and the response has no action.
  create_egress_rule: [/defaultEgressPolicy/, /get_isolated_network/, /"allow" network[^;]*blocks/, /"deny" network[^.]*permits/, /defaultEgressPolicy is absent, tell the user/, /effect of the rule is not known/, /action field of the response, when present/],
  // The update deletes the old rule and creates a new rule with a new ID.
  update_egress_rule: [/replaces the rule/, /new rule ID/],
  // The call also changes the VM name, and the guest needs a stop and a start.
  // The model asks the user before it stops the VM. The new name shows in
  // get_vm only after a short delay.
  update_vm_hostname: [/name in the account/, /can take a short time to show in get_vm/, /stop and a start/, /Ask the user before you stop the VM/],
  // An update with no ttl sets the TTL to the default, 14400 seconds.
  update_dns_record: [/omitted ttl resets to 14400 seconds/, /current ttl/],
  // The rule is always inbound. An outbound rule is a different tool.
  create_firewall_rule: [/inbound/, /create_egress_rule/],
  // On a VPC IP, the first rule sets the tier of the IP.
  create_port_forwarding_rule: [/VPC tier of the IP/, /first rule on the IP sets that tier/],
  // A VPC IP with no rules takes the tier of the VM. One IP for each VM.
  enable_static_nat: [/not the source NAT IP/, /takes the VPC tier of the VM/, /disable_static_nat on the other IP first/],
};

test("descriptions state the results that the user does not expect", () => {
  const byName = new Map(ALL_TOOLS.map((t) => [t.name, t]));
  for (const [name, facts] of Object.entries(REQUIRED_DESCRIPTION_FACTS)) {
    const def = byName.get(name);
    assert.ok(def, `${name} is a tool`);
    for (const fact of facts) assert.match(def.description, fact, `${name} description`);
  }
});

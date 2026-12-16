// MCP (Model Context Protocol) JSON-RPC 2.0 server core.
//
// Transport-agnostic on purpose: background.js feeds it parsed JSON-RPC
// messages received over browser-extension messaging (runtime.onMessageExternal
// / runtime.onConnectExternal). Nothing here touches the network, tabs or the
// browser APIs, so the same core can back another transport later.
//
// Loaded as a classic script (Chrome service worker importScripts, Firefox
// background.scripts, Node test harness) and exposes globalThis.WmcMcp.
(function (root) {
  "use strict";

  // Newest first. The server answers with the client's version when it is in
  // this list, otherwise with the newest version it supports.
  const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
  const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

  const ERR = {
    PARSE: -32700,
    INVALID_REQUEST: -32600,
    METHOD_NOT_FOUND: -32601,
    INVALID_PARAMS: -32602,
    INTERNAL: -32603,
    UNAUTHORIZED: -32001,
  };

  class McpError extends Error {
    constructor(code, message, data) {
      super(message);
      this.name = "McpError";
      this.code = code;
      if (data !== undefined) this.data = data;
    }
  }

  function isObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  function errorResponse(id, code, message, data) {
    const error = { code, message };
    if (data !== undefined) error.data = data;
    return { jsonrpc: "2.0", id: id === undefined ? null : id, error };
  }

  // Small JSON-Schema subset validator: type, required, properties, enum,
  // items. Enough to reject malformed tools/call arguments with -32602 while
  // keeping zero dependencies.
  function validateValue(value, schema, path, errors) {
    if (!schema || typeof schema !== "object") return;
    if (Array.isArray(schema.enum) && !schema.enum.some((item) => item === value)) {
      errors.push(`${path}: must be one of ${schema.enum.join(", ")}`);
      return;
    }
    const type = schema.type;
    if (type) {
      let ok = true;
      if (type === "string") ok = typeof value === "string";
      else if (type === "number") ok = typeof value === "number" && Number.isFinite(value);
      else if (type === "integer") ok = typeof value === "number" && Number.isInteger(value);
      else if (type === "boolean") ok = typeof value === "boolean";
      else if (type === "array") ok = Array.isArray(value);
      else if (type === "object") ok = isObject(value);
      else if (type === "null") ok = value === null;
      if (!ok) {
        errors.push(`${path}: expected ${type}`);
        return;
      }
    }
    if (type === "array" && schema.items && Array.isArray(value)) {
      value.forEach((item, index) => validateValue(item, schema.items, `${path}[${index}]`, errors));
    }
    if (type === "object" && isObject(value)) {
      for (const key of schema.required || []) {
        if (value[key] === undefined) errors.push(`${path}.${key}: is required`);
      }
      if (schema.properties) {
        for (const key of Object.keys(schema.properties)) {
          if (value[key] !== undefined) validateValue(value[key], schema.properties[key], `${path}.${key}`, errors);
        }
      }
    }
  }

  function validateArguments(args, schema) {
    const errors = [];
    if (!isObject(args)) errors.push("arguments: expected object");
    else validateValue(args, schema || {}, "arguments", errors);
    return errors;
  }

  function normalizeToolResult(result) {
    if (result && Array.isArray(result.content)) return result;
    const text =
      typeof result === "string"
        ? result
        : result === undefined
          ? ""
          : JSON.stringify(result, null, 2);
    return { content: [{ type: "text", text }] };
  }

  function createServer(options) {
    const tools = Array.isArray(options.tools) ? options.tools : [];
    const toolMap = new Map(tools.map((tool) => [tool.name, tool]));
    const callTool = options.callTool;
    const serverInfo = options.serverInfo || { name: "wmc-ide-mcp", version: "0.5.0" };
    const instructions = options.instructions || "";

    async function dispatch(method, rawParams) {
      const params = isObject(rawParams) ? rawParams : {};
      switch (method) {
        case "initialize": {
          const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
          const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : LATEST_PROTOCOL_VERSION;
          const result = {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo,
          };
          if (instructions) result.instructions = instructions;
          return result;
        }
        case "ping":
          return {};
        case "tools/list":
          return { tools };
        case "tools/call": {
          const name = params.name;
          if (typeof name !== "string" || !name) {
            throw new McpError(ERR.INVALID_PARAMS, "tools/call requires a tool name");
          }
          const tool = toolMap.get(name);
          if (!tool) throw new McpError(ERR.INVALID_PARAMS, `Unknown tool: ${name}`);
          const args = params.arguments === undefined || params.arguments === null ? {} : params.arguments;
          const errors = validateArguments(args, tool.inputSchema);
          if (errors.length) {
            throw new McpError(ERR.INVALID_PARAMS, `Invalid arguments for ${name}: ${errors.join("; ")}`);
          }
          try {
            const result = await callTool(name, args);
            return normalizeToolResult(result);
          } catch (error) {
            // Tool execution errors are reported in the result with isError,
            // not as JSON-RPC protocol errors (MCP spec).
            return {
              content: [{ type: "text", text: error && error.message ? error.message : String(error) }],
              isError: true,
            };
          }
        }
        default:
          if (typeof method === "string" && method.startsWith("notifications/")) return undefined;
          throw new McpError(ERR.METHOD_NOT_FOUND, `Method not found: ${method}`);
      }
    }

    async function handleOne(message) {
      if (!isObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
        const id = isObject(message) && message.id !== undefined ? message.id : null;
        return errorResponse(id, ERR.INVALID_REQUEST, "Invalid Request");
      }
      const isNotification = message.id === undefined;
      try {
        const result = await dispatch(message.method, message.params);
        if (isNotification) return undefined;
        if (result === undefined) return undefined;
        return { jsonrpc: "2.0", id: message.id, result };
      } catch (error) {
        if (isNotification) return undefined;
        const isMcp = error instanceof McpError;
        return errorResponse(
          message.id,
          isMcp ? error.code : ERR.INTERNAL,
          error && error.message ? error.message : String(error),
          isMcp ? error.data : undefined,
        );
      }
    }

    // Accepts a single JSON-RPC message or a batch array. Resolves to the
    // JSON-RPC response object (array for batches), or null when the input
    // was only notifications / produced no responses.
    async function handle(payload) {
      if (Array.isArray(payload)) {
        if (!payload.length) return errorResponse(null, ERR.INVALID_REQUEST, "Invalid Request: empty batch");
        const responses = [];
        for (const message of payload) {
          const response = await handleOne(message);
          if (response !== undefined) responses.push(response);
        }
        return responses.length ? responses : null;
      }
      const response = await handleOne(payload);
      return response === undefined ? null : response;
    }

    return {
      handle,
      tools,
      toolMap,
      serverInfo,
      supportedProtocolVersions: SUPPORTED_PROTOCOL_VERSIONS.slice(),
    };
  }

  root.WmcMcp = {
    createServer,
    McpError,
    validateArguments,
    SUPPORTED_PROTOCOL_VERSIONS,
    LATEST_PROTOCOL_VERSION,
    ERR,
  };
})(typeof globalThis !== "undefined" ? globalThis : this);

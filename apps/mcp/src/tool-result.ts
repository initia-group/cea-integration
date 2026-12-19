import type { McpServer, ServerContext, StandardSchemaWithJSON, ToolAnnotations } from '@modelcontextprotocol/server';
import type * as z from 'zod';
import { CeaMcpError } from './errors.js';

export type Structured = Record<string, unknown>;

export type ToolResult = {
  [key: string]: unknown;
  content: { type: 'text'; text: string }[];
  structuredContent: Structured;
  isError?: boolean;
};

function result(structured: Structured, isError = false): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(structured, null, 2) }],
    structuredContent: structured,
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * Runs a tool and turns failures into structured errors. Unexpected failures
 * are reported without their message, which could carry data the assistant
 * must not see.
 */
export async function runTool(log: (message: string) => void, action: () => Promise<Structured>): Promise<ToolResult> {
  try {
    return result(await action());
  } catch (error) {
    if (error instanceof CeaMcpError) return result({ error: { code: error.code, message: error.message, ...error.details } }, true);
    log(`Unexpected failure: ${error instanceof Error ? error.name : 'unknown'}`);
    return result({ error: { code: 'internalError', message: 'The CEA MCP server failed unexpectedly. Try again.' } }, true);
  }
}


/** A tool argument that violates the tool's input schema, in the form of CEA's validation problems. */
export type ArgumentProblem = {
  readonly field: string;
  readonly code: 'argumentMissing' | 'argumentInvalid';
  readonly message: string;
};

function fieldOf(path: readonly PropertyKey[]): string {
  return path.reduce<string>((field, key) => (typeof key === 'number' ? `${field}[${key}]` : field === '' ? String(key) : `${field}.${String(key)}`), '');
}

function valueAt(value: unknown, path: readonly PropertyKey[]): unknown {
  return path.reduce<unknown>((current, key) => (typeof current === 'object' && current !== null ? (current as Record<PropertyKey, unknown>)[key] : undefined), value);
}

/** Describes every issue of a failed argument check with the path of the offending field. */
export function argumentProblems(args: unknown, error: z.ZodError): ArgumentProblem[] {
  return error.issues.map((issue) => {
    const field = fieldOf(issue.path) || 'arguments';
    const missing = issue.code === 'invalid_type' && issue.path.length > 0 && valueAt(args, issue.path) === undefined;
    return { field, code: missing ? 'argumentMissing' : 'argumentInvalid', message: missing ? 'Required argument is missing.' : issue.message };
  });
}

/**
 * Advertises the schema in tools/list but lets every argument through the
 * SDK's own check, which would answer violations as plain text only; the
 * registered tool checks the arguments itself and answers validationFailed.
 */
function advertisedOnly<Input extends z.ZodType>(schema: Input): StandardSchemaWithJSON<z.input<Input>, unknown> {
  return {
    '~standard': {
      version: 1,
      vendor: 'cea',
      validate: (value: unknown) => ({ value }),
      jsonSchema: schema['~standard'].jsonSchema,
    },
  };
}

/**
 * A tool without an input schema takes no arguments and is listed without
 * one, as the SDK does; adding a schema later makes it check its arguments.
 */
export type ToolConfig<Input extends z.ZodType> = {
  readonly title: string;
  readonly description: string;
  readonly inputSchema?: Input;
  readonly annotations: ToolAnnotations;
};

/** Registers a tool whose argument violations and failures return structured errors. */
export type RegisterTool = <Input extends z.ZodType = z.ZodObject<Record<string, never>>>(
  name: string,
  config: ToolConfig<Input>,
  action: (input: z.output<Input>, context: ServerContext) => Promise<Structured>,
) => void;

export function toolRegistration(server: McpServer, log: (message: string) => void): RegisterTool {
  return <Input extends z.ZodType>(
    name: string,
    { inputSchema, ...metadata }: ToolConfig<Input>,
    action: (input: z.output<Input>, context: ServerContext) => Promise<Structured>,
  ) => {
    if (inputSchema === undefined) {
      // Without a schema the tool takes no arguments; the SDK passes none.
      server.registerTool(name, metadata, (context) => runTool(log, () => action({} as z.output<Input>, context)));
      return;
    }
    server.registerTool(name, { ...metadata, inputSchema: advertisedOnly(inputSchema) }, (args, context) => runTool(log, async () => {
      const parsed = inputSchema.safeParse(args ?? {});
      if (!parsed.success) {
        throw new CeaMcpError('validationFailed', `The arguments of ${name} do not match its input schema; nothing was done. Fix every problem and try again.`,
          { problems: argumentProblems(args, parsed.error) });
      }
      return action(parsed.data, context);
    }));
  };
}

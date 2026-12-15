export class UsageError extends Error {}

export function readOperation(args, command, allowed, prefix = "") {
  const [operation, ...rest] = args;
  if (operation === undefined) {
    throw new UsageError(`${prefix}Missing ${command} operation; choose ${allowed.join(", ")}`);
  }
  if (!allowed.includes(operation)) {
    const kind = operation.startsWith("-") ? "option" : "operation";
    throw new UsageError(`${prefix}Unknown ${command} ${kind}: ${JSON.stringify(operation)}`);
  }
  return [operation, rest];
}

export function readPositionals(args, names, { literalLast = false } = {}) {
  const values = names.map((name, index) => {
    const value = args[index];
    const literal = literalLast && index === names.length - 1;
    if (value === undefined || (!literal && value.startsWith("--"))) {
      const next = value === undefined ? "" : ` before ${JSON.stringify(value)}`;
      throw new UsageError(`Missing ${name}${next}`);
    }
    return value;
  });
  return [values, args.slice(names.length)];
}

export const literalValue = Symbol("option value that may start with --");

// Definitions map flags to true (switch), literalValue, null (unchecked
// non-option value), or a [predicate, expectation] pair.
export function readOptions(args, definitions, required = [], prefix = "") {
  const options = new Map();
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (!Object.hasOwn(definitions, flag)) {
      const kind = flag.startsWith("-") ? "Unknown option" : "Unexpected argument";
      throw new UsageError(`${prefix}${kind}: ${JSON.stringify(flag)}`);
    }
    if (options.has(flag)) throw new UsageError(`${prefix}Duplicate option ${flag}`);
    const definition = definitions[flag];
    if (definition === true) {
      options.set(flag, true);
      continue;
    }
    const value = args[++index];
    if (value === undefined || (definition !== literalValue && value.startsWith("--"))) {
      throw new UsageError(`${prefix}Missing value for ${flag}`);
    }
    if (Array.isArray(definition) && !definition[0](value)) {
      throw new UsageError(`${prefix}Invalid value for ${flag}; expected ${definition[1]}`);
    }
    options.set(flag, value);
  }
  for (const flag of required) {
    if (!options.has(flag)) throw new UsageError(`${prefix}Missing required option ${flag}`);
  }
  return options;
}

import { readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The main export works without `pg`: applications without PostgreSQL install
// nothing extra (decision 5 of docs/specs/mcp-access-management.md).

const source = dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(join(source, '..', 'package.json'), 'utf8'));

/** Every module the given module reaches through its static and type imports, with the bare specifiers it names. */
function reachable(entry: string) {
  const modules = new Set<string>();
  const packages = new Set<string>();
  const visit = (path: string) => {
    if (modules.has(path)) return;
    modules.add(path);
    for (const [, specifier] of readFileSync(path, 'utf8').matchAll(/(?:from|import)\s*\(?\s*'([^']+)'/g)) {
      if (specifier!.startsWith('.')) visit(join(dirname(path), specifier!.replace(/\.js$/, '.ts')));
      else packages.add(specifier!);
    }
  };
  visit(join(source, entry));
  return { modules: [...modules].map((path) => relative(source, path)), packages: [...packages] };
}

describe('package exports', () => {
  it('keeps the PostgreSQL storage out of the main export, which imports no pg', () => {
    const main = reachable('index.ts');
    expect(main.modules.filter((path) => path.startsWith('postgres'))).toEqual([]);
    expect(main.packages.filter((name) => name === 'pg' || name.startsWith('pg/'))).toEqual([]);
  });

  it('offers the PostgreSQL storage as its own export path that imports no pg either', () => {
    const postgres = manifest.exports['./postgres'];
    expect(join(source, '..', postgres['cea-source'])).toBe(join(source, 'postgres', 'index.ts'));
    expect([postgres.types, postgres.default].map((target: string) => join(target)))
      .toEqual([join('dist', 'postgres', 'index.d.ts'), join('dist', 'postgres', 'index.js')]);
    expect(reachable('postgres/index.ts').packages.filter((name) => name === 'pg' || name.startsWith('pg/'))).toEqual([]);
    expect(manifest.peerDependencies).toEqual({ pg: '^8.0.0' });
    expect(manifest.peerDependenciesMeta).toEqual({ pg: { optional: true } });
    expect(manifest.dependencies.pg).toBeUndefined();
  });

  it('offers the versioned migrations, the migrate function and the deprecated table text on the PostgreSQL export path', async () => {
    const postgres = await import('./postgres/index.js');
    expect(typeof postgres.migratePostgresStorage).toBe('function');
    expect(postgres.postgresStorageMigrations.map(({ id }) => id)).toEqual(['0001-create-storage-tables']);
    expect(Object.isFrozen(postgres.postgresStorageMigrations)).toBe(true);
    expect(postgres.postgresStorageMigrations[0]!.sql).toBe(postgres.postgresStorageTablesSql);
    expect(postgres.postgresStorageTablesSql).toContain('CREATE TABLE cea_relying_party_sessions');
    const main: Record<string, unknown> = await import('./index.js');
    expect(main.migratePostgresStorage).toBeUndefined();
  });
});

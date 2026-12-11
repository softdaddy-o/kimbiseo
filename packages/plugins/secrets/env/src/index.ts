import type { PluginContext, SecretResolver, SecretsPlugin } from '@kimbiseo/contracts';

export const manifest: SecretsPlugin['manifest'] = { slot: 'secrets', apiVersion: '1.0.0', capabilities: {} };

/**
 * The default `secrets` plugin (core-extensions 4.15.14): a secret name is an environment variable name. An empty value counts as unset.
 * Only names that look like variable names are read, so a settings value can never name anything else. Option `env` replaces the
 * environment (tests).
 */
export function create(ctx: Pick<PluginContext, 'options'>): SecretResolver {
  const env = (ctx.options.env as Record<string, string | undefined> | undefined) ?? process.env;
  return {
    async resolve(name) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return undefined;
      const v = env[name];
      return v === undefined || v === '' ? undefined : v;
    },
  };
}

import { ErrorCode, OpenFeature } from "@openfeature/server-sdk";
import type { FlagSubject } from "../../usecases/ports.js";
import { FlagFileProvider } from "./flag-file-provider.js";
import type { FlagFileOptions } from "./flag-file-provider.js";

export interface FeatureFlagsOptions<Name extends string> extends Omit<FlagFileOptions, "flags"> {
  /** Every flag of the service with what counts while no valid file says otherwise. */
  defaults: Readonly<Record<Name, boolean>>;
}

export interface StartedFlags<Name extends string> {
  isOn: (flag: Name, subject: FlagSubject) => Promise<boolean>;
  stop: () => Promise<void>;
}

/**
 * The flags of a service through OpenFeature, decided by the mounted file. A rule in the file sees the user as
 * `targetingKey` and the organization as `tenant`. OpenFeature is one per process, so this starts once.
 */
export async function startFeatureFlags<Name extends string>({ defaults, ...file }: FeatureFlagsOptions<Name>): Promise<StartedFlags<Name>> {
  await OpenFeature.setProviderAndWait(new FlagFileProvider({ ...file, flags: Object.keys(defaults) }));
  const client = OpenFeature.getClient();
  return {
    isOn: async (flag, { tenantId, userId }) => {
      const { value, errorCode, errorMessage } = await client.getBooleanDetails(flag, defaults[flag], { targetingKey: userId, tenant: tenantId });
      // Not found means no valid file yet, which has its line in the log already.
      if (errorCode !== undefined && errorCode !== ErrorCode.FLAG_NOT_FOUND) {
        file.logger.warn({ flag, tenantId, problem: errorMessage }, "A feature flag cannot be decided; its default counts");
      }
      return value;
    },
    stop: () => OpenFeature.close(),
  };
}

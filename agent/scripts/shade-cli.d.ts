// Types for the shade-agent-cli 2.4.0 modules the TEE deploy script reuses, so the compose hash
// and measurements match what the official CLI computes.
declare module "@neardefi/shade-agent-cli/dist/src/utils/measurements.js" {
  export interface FullMeasurementsHex {
    rtmrs: { mrtd: string; rtmr0: string; rtmr1: string; rtmr2: string };
    key_provider_event_digest: string;
    app_compose_hash_payload: string;
  }
  export function getMeasurements(
    isTee: boolean,
    dockerComposePath: string,
    dstackVersion: string,
    instanceType: string,
    options: { publicLogs: boolean; publicSysinfo: boolean },
  ): FullMeasurementsHex;
  export function extractAllowedEnvs(dockerComposePath: string): string[];
  export function buildAppComposeForDeploy(
    dockerComposeFileContent: string,
    allowedEnvs: string[],
    options: { publicLogs: boolean; publicSysinfo: boolean },
  ): Record<string, any>;
}
declare module "@neardefi/shade-agent-cli/dist/src/utils/ppids.js" {
  export function getPpids(isTee: boolean): Promise<string[]>;
}
declare module "@neardefi/shade-agent-cli/dist/src/utils/phala-deploy.js" {
  export function deployToPhala(options: {
    appName: string;
    apiKey: string;
    composePath: string;
    envFilePath?: string;
    allowedEnvKeys?: string[];
    dstackVersion: string;
    instanceType: string;
    publicLogs: boolean;
    publicSysinfo: boolean;
  }): Promise<{ success: boolean; vm_uuid: string; name: string; app_id: string; dashboard_url: string }>;
}

export declare const INSTALLED_ADD_ONS: readonly string[]
export declare class AddOnConfigurationError extends Error { problems: string[] }
export declare function resolveEnabledAddOns(env?: Record<string, string | undefined>): readonly string[]

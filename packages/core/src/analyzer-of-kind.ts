/**
 * The id of the analyzer that produces findings of a kind (the `analyzers` list of a scan result).
 * Used to tell whether a finding that is missing from a scan is really gone (its analyzer ran) or
 * merely not looked for (its analyzer failed or was skipped). Undefined for a kind several
 * analyzers can produce (`chain`) or one that is not known.
 */
export function analyzerOfKind(kind: string): string | undefined {
  switch (kind) {
    case 'dep_cve':
      return 'dependencies';
    case 'secret':
      return 'secrets';
    case 'authz':
      return 'authz';
    case 'prompt_injection':
      return 'injection';
    case 'taint':
    case 'iac':
    case 'supply_chain':
    case 'ci_workflow':
    case 'bug':
      return 'taint';
    default:
      return undefined;
  }
}

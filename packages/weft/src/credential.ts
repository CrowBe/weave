const CREDENTIAL =
  /(?<![A-Za-z0-9])(?:sk[-_]|Bearer\s+|eyJ|gh[pousr]_|github_pat_|AKIA|AIza|xox[abp]-|-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----)/i;

export const hasCredential = (text: string): boolean => CREDENTIAL.test(text);

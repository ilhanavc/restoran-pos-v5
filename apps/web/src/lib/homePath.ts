/**
 * The page a person lands on after login, and when a page is not for their role.
 * The dashboard is built from reports, which the server gives to admin and
 * cashier only — a waiter or cook used to land on a page full of errors
 * (audit N-128).
 */
export function homePathFor(role: string | undefined): string {
  if (role === 'kitchen') return '/kds';
  if (role === 'waiter') return '/tables';
  return '/dashboard';
}

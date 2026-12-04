'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';

export function Nav() {
  const { me, refresh } = useAuth();
  const router = useRouter();
  const canCreate = me?.role === 'creator' || me?.role === 'admin';

  async function logout() {
    await api.POST('/api/auth/logout');
    await refresh();
    router.push('/');
  }

  return (
    <header className="nav">
      <Link href="/" className="brand">
        streamlab
      </Link>
      <nav aria-label="Main">
        <Link href="/">Browse</Link>
        {canCreate && <Link href="/studio">Studio</Link>}
        {canCreate && <Link href="/studio/live">Live</Link>}
        {me ? (
          <>
            <span className="who">{me.email}</span>
            <button type="button" className="link" onClick={logout}>
              Log out
            </button>
          </>
        ) : me === null ? (
          <>
            <Link href="/login">Log in</Link>
            <Link href="/signup">Sign up</Link>
          </>
        ) : null}
      </nav>
    </header>
  );
}

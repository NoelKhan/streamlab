'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { api, errorMessage } from '@/lib/api';
import { useAuth } from '@/lib/auth';

export default function LoginPage() {
  const router = useRouter();
  const { refresh } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    const { data, error: err } = await api.POST('/api/auth/login', { body: { email, password } });
    if (!data) return setError(errorMessage(err, 'Could not log in'));
    await refresh();
    router.push(data.role === 'viewer' ? '/' : '/studio');
  }

  return (
    <>
      <h1>Log in</h1>
      <form className="form" onSubmit={submit}>
        <label>
          Email
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" />
        </label>
        <label>
          Password
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            autoComplete="current-password"
          />
        </label>
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        <button type="submit">Log in</button>
      </form>
      <p>
        <Link href="/signup">Create an account</Link> · <Link href="/reset-password">Forgot your password?</Link>
      </p>
    </>
  );
}

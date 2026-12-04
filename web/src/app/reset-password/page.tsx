'use client';

import { useSearchParams } from 'next/navigation';
import { Suspense, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { api, errorMessage } from '@/lib/api';

function ResetForm() {
  const token = useSearchParams().get('token');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function request(event: FormEvent) {
    event.preventDefault();
    setError(null);
    const { error: err, response } = await api.POST('/api/auth/password-reset/request', { body: { email } });
    if (err || !response.ok) return setError(errorMessage(err, 'Could not request a reset'));
    setMessage('If that email has an account, a reset link has been issued.');
  }

  async function confirm(event: FormEvent) {
    event.preventDefault();
    if (!token) return;
    setError(null);
    const { error: err, response } = await api.POST('/api/auth/password-reset/confirm', { body: { token, password } });
    if (err || !response.ok) return setError(errorMessage(err, 'Could not reset the password'));
    setMessage('Password changed. You can log in with it now.');
  }

  return (
    <>
      <h1>Reset password</h1>
      {token ? (
        <form className="form" onSubmit={confirm}>
          <label>
            New password (at least 10 characters)
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              minLength={10}
              autoComplete="new-password"
            />
          </label>
          <button type="submit">Set new password</button>
        </form>
      ) : (
        <form className="form" onSubmit={request}>
          <label>
            Email
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              autoComplete="email"
            />
          </label>
          <button type="submit">Send reset link</button>
        </form>
      )}
      {message && <p role="status">{message}</p>}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <p>
        <Link href="/login">Back to log in</Link>
      </p>
    </>
  );
}

export default function ResetPasswordPage() {
  return (
    <Suspense fallback={<p className="notice">Loading...</p>}>
      <ResetForm />
    </Suspense>
  );
}

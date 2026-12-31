import { useState } from 'preact/hooks';
import type { TargetedSubmitEvent } from 'preact';
import { Link } from 'preact-router/match';
import { api, errorMessage } from '..';

function submitLabel(busy: boolean, registering: boolean): string {
  if (busy) return 'Please wait...';
  return registering ? 'Register' : 'Log in';
}

type AccountFormProps = {
  registering: boolean;
  onSuccess: (account: { active: boolean }) => void;
  notice: string;
};

export default function AccountForm({ registering, onSuccess, notice }: AccountFormProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: TargetedSubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const body = Object.fromEntries(new FormData(event.currentTarget));
    setBusy(true);
    setError('');
    try {
      const { data } = await api.post(registering ? '/api/auth/register' : '/api/auth/login', body);
      onSuccess(data.user);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section class="row justify-content-center py-4 py-md-5">
      <div class="col-12 col-sm-10 col-md-8 col-lg-5">
        <div class="card shadow-sm">
          <div class="card-body p-4">
            <div class="text-center mb-4">
              <h1 class="h3 mb-1">{registering ? 'Create an account' : 'Welcome back'}</h1>
              <p class="text-body-secondary mb-0">
                The first account is an active administrator. Later accounts need administrator approval.
              </p>
            </div>
            {notice && (
              <div class="alert alert-success" role="status">
                {notice}
              </div>
            )}
            {error && (
              <div class="alert alert-danger" role="alert">
                {error}
              </div>
            )}
            <form onSubmit={submit}>
              <div class="mb-3">
                <label class="form-label" htmlFor="username">
                  Username
                </label>
                <input
                  class="form-control"
                  id="username"
                  name="username"
                  required
                  minLength={3}
                  maxLength={64}
                  pattern="[A-Za-z0-9][A-Za-z0-9_.-]{2,63}"
                  autoComplete="username"
                />
              </div>
              <div class="mb-4">
                <label class="form-label" htmlFor="password">
                  Password <span class="text-body-secondary fw-normal">(10-128 characters)</span>
                </label>
                <input
                  class="form-control"
                  id="password"
                  name="password"
                  type="password"
                  required
                  minLength={10}
                  maxLength={128}
                  autoComplete={registering ? 'new-password' : 'current-password'}
                />
              </div>
              <button class="btn btn-primary w-100" type="submit" disabled={busy}>
                {submitLabel(busy, registering)}
              </button>
            </form>
            <p class="text-center small text-body-secondary mt-3 mb-0">
              {registering ? 'Already registered?' : 'New to Gateway Manager?'}{' '}
              <Link
                href={registering ? '/login' : '/register'}
                aria-disabled={busy}
                onClick={(event) => {
                  if (busy) {
                    event.preventDefault();
                    event.stopPropagation();
                  }
                }}
              >
                {registering ? 'Log in' : 'Create an account'}
              </Link>
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}

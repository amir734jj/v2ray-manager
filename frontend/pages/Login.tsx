import AccountForm from '../components/AccountForm.tsx';

export default function Login({ onLogin, notice }) {
  return <AccountForm onSuccess={onLogin} notice={notice} />;
}

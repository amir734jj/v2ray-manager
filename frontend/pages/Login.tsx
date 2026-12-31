import { AccountForm } from '../components';

export default function Login({ onLogin, notice }) {
  return <AccountForm onSuccess={onLogin} notice={notice} />;
}

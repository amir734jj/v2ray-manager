import { AccountForm } from '../components';

export default function Login({ onLogin, notice = '' }) {
  return <AccountForm registering={false} onSuccess={onLogin} notice={notice} />;
}

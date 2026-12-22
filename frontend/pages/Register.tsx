import AccountForm from '../components/AccountForm.tsx';

export default function Register({ onRegistered }) {
  return <AccountForm registering onSuccess={onRegistered} />;
}

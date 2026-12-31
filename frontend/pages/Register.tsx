import { AccountForm } from '../components';

export default function Register({ onRegistered }) {
  return <AccountForm registering onSuccess={onRegistered} notice="" />;
}

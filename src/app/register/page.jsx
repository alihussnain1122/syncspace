import { Suspense } from 'react';
import AuthForm from '../../components/AuthForm';

export const metadata = { title: 'Create account · SyncSpace' };

export default function RegisterPage() {
  return (
    <Suspense>
      <AuthForm mode="register" />
    </Suspense>
  );
}

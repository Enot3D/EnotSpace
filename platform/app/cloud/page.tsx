import { Cloud } from '../../components/cloud';

export default async function Page({ searchParams }: { searchParams: Promise<{ mode?: string }> }) {
  const mode = (await searchParams).mode;
  return <Cloud key={mode} mode={mode === 'signup' || mode === 'profile' || mode === 'create' || mode === 'reset' ? mode : 'login'} />;
}

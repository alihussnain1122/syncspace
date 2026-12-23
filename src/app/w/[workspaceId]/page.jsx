import IdeApp from '../../../components/ide/IdeApp';

export const metadata = { title: 'Workspace · SyncSpace' };

export default async function WorkspacePage({ params }) {
  const { workspaceId } = await params;
  return <IdeApp workspaceId={workspaceId} />;
}

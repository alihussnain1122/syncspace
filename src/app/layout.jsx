import UpdateBanner from '../components/UpdateBanner';
import './globals.css';

export const metadata = {
  title: 'SyncSpace',
  description: 'Collaborative code editing in the browser.',
};

export const viewport = {
  themeColor: '#121316',
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body className="h-full overflow-hidden">
        {children}
        <UpdateBanner />
      </body>
    </html>
  );
}

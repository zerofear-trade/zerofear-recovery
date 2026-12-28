import './globals.css';

export const metadata = {
  title: 'ZeroFear vault recovery',
  description: 'Close your ZeroFear vault and take your money out, without ZeroFear’s website or keeper.',
};
export const viewport = { themeColor: '#101314' };

export default function Layout({ children }) {
  return <html lang="en"><body>{children}</body></html>;
}

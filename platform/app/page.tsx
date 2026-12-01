import Link from 'next/link';
import { ActionLink } from '../components/ui';

export default function Home() {
  return <main className="landing">
    <header className="landing-header">
      <Link href="/" aria-label="ENOT Space, главная">
        <img src="/enot/logos/enot-space-color.svg" width="146" height="44" alt="ENOT Space" />
      </Link>
      <nav aria-label="Аккаунт студии">
        <ActionLink href="/cloud" icon="user">Войти</ActionLink>
        <ActionLink href="/cloud?mode=signup">Регистрация</ActionLink>
      </nav>
    </header>
    <section className="landing-hero">
      <div>
        <h1>3D-печать<br />от идеи до изделия</h1>
        <p>Закажите печать по модели или фотографии. Управляйте заказами, материалами и производством в своей студии.</p>
        <div className="actions">
          <ActionLink primary href="/order" icon="store">Заказать 3D-печать</ActionLink>
          <ActionLink href="/cloud" icon="production">Управление студией</ActionLink>
        </div>
      </div>
      <div className="landing-visual">
        <img src="/enot/illustrations/bracket.webp" alt="Кронштейн, изготовленный на 3D-принтере" />
      </div>
    </section>
  </main>;
}

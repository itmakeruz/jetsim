import { esimReadyEmail } from './email-sender.helper';

describe('esimReadyEmail', () => {
  const OLD = process.env.SITE_URL;
  afterEach(() => { process.env.SITE_URL = OLD; });

  it('contains install steps, login steps, a link to My eSIMs and the attached QR', () => {
    process.env.SITE_URL = 'https://jetsim.ru/';
    const m = esimReadyEmail({ tariffName: 'Турция', dataGb: 10 });
    expect(m.html).toContain('cid:qrimage');
    expect(m.html).toContain('href="https://jetsim.ru/myesim"');
    expect(m.html).toContain('Добавить eSIM');
    expect(m.html).toContain('Введите код из письма');
    expect(m.html).toContain('Турция');
    expect(m.text).toContain('https://jetsim.ru/myesim');
    expect(m.subject).toContain('eSIM');
  });

  it('escapes the tariff name and never embeds activation links or upload paths', () => {
    const m = esimReadyEmail({ tariffName: '<script>alert(1)</script>' });
    expect(m.html).not.toContain('<script>');
    expect(m.html).toContain('&lt;script&gt;');
    expect(m.html).not.toMatch(/LPA:|esimsetup|\/uploads\//);
  });

  it('works without tariff info', () => {
    expect(esimReadyEmail().html).toContain('Ваша eSIM готова');
  });
});

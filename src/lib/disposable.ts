/**
 * Throwaway-mailbox services, refused at registration (spam accounts are
 * almost always registered with them). Subdomains match too. Boards can add
 * more in the setting registration.blocked_domains.
 */
export const DISPOSABLE_DOMAINS = [
  "mailinator.com", "mailinator.net", "mailinator2.com", "guerrillamail.com", "guerrillamail.net", "guerrillamail.org",
  "guerrillamail.biz", "guerrillamail.de", "guerrillamailblock.com", "grr.la", "sharklasers.com", "spam4.me", "pokemail.net",
  "10minutemail.com", "10minutemail.net", "10minutemail.co.uk", "20minutemail.com", "tempmail.com", "temp-mail.org", "temp-mail.io",
  "tempmail.net", "tempmailo.com", "tempmail.plus", "tempail.com", "tempr.email", "tempinbox.com", "temporary-mail.net",
  "throwawaymail.com", "trashmail.com", "trashmail.de", "trashmail.net", "trash-mail.com", "yopmail.com", "yopmail.net", "yopmail.fr",
  "getnada.com", "nada.email", "dispostable.com", "maildrop.cc", "mailnesia.com", "mintemail.com", "fakeinbox.com", "mohmal.com",
  "emailondeck.com", "discard.email", "discardmail.com", "discardmail.de", "mailcatch.com", "spamgourmet.com", "mytemp.email",
  "moakt.com", "moakt.cc", "burnermail.io", "fakemail.net", "emailfake.com", "email-fake.com", "generator.email", "dropmail.me",
  "mail.tm", "mail.gw", "inboxkitten.com", "mailpoof.com", "spambox.us", "spamfree24.org", "jetable.org", "mailexpire.com",
  "tempmailaddress.com", "byom.de", "einrot.com", "wegwerfmail.de", "wegwerfmail.net", "trbvm.com", "armyspy.com", "cuvox.de",
  "dayrep.com", "einrot.de", "fleckens.hu", "gustr.com", "jourrapide.com", "rhyta.com", "superrito.com", "teleworm.us",
  "mailforspam.com", "spamex.com", "anonbox.net", "mvrht.net", "harakirimail.com", "luxusmail.org", "minuteinbox.com",
  "linshiyouxiang.net", "bccto.me", "chacuo.net", "027168.com", "zetmail.com", "vomoto.com", "kzccv.com", "qiott.com",
  "nwytg.net", "xojxe.com", "ezztt.com", "1secmail.com", "1secmail.net", "1secmail.org", "esiix.com", "wwjmp.com",
  "txcct.com", "cmail.club", "emltmp.com", "spymail.one", "tmail.ws", "tmpmail.org", "tmpmail.net", "mailto.plus",
  "fexpost.com", "fexbox.org", "rover.info", "inpwa.com", "mailbox.in.ua", "knmcadibav.com", "tmpeml.com", "wuuvo.com",
];

export function isDisposable(email: string, extra: string[] = []): boolean {
  const host = email.slice(email.lastIndexOf("@") + 1).toLowerCase().replace(/\.$/, "");
  return [...DISPOSABLE_DOMAINS, ...extra.map((d) => d.toLowerCase().replace(/^@/, ""))].some((d) => d && (host === d || host.endsWith("." + d)));
}

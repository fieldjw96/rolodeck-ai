import Image from "next/image";

import { signIn } from "../actions";
import { signInErrorMessage } from "../errors";
import icon from "../../icon.svg";
import styles from "../panel.module.css";

/**
 * The unlisted door. A plain form posting to a Server Action, with no client component
 * anywhere in it, so nothing on this page can reach for a Supabase client of its own.
 *
 * Nothing links here, deliberately: Google is the front door (docs/adr/0021) and this exists
 * for the deploy smoke test, which cannot use it. There is no "create an account" link either
 * — anyone may sign up, but they do it through Google, which owns the credential.
 */
export function LoginForm({ error }: { error?: unknown }) {
  const message = signInErrorMessage(error);

  return (
    <form action={signIn} className={styles.panel}>
      <div className={styles.brand}>
        <Image
          src={icon}
          alt=""
          aria-hidden="true"
          width={24}
          height={24}
          unoptimized
          className={styles.icon}
        />
        <p className={styles.wordmark}>Rolodeck AI</p>
      </div>
      <h1 className={styles.title}>Sign in</h1>
      <p className={styles.subtitle}>
        Bay Area startups, one Profile at a time.
      </p>

      <div className={styles.field}>
        <label className={styles.label} htmlFor="email">
          Email
        </label>
        <input
          className={styles.input}
          id="email"
          name="email"
          type="email"
          autoComplete="email"
          required
        />
      </div>

      <div className={styles.field}>
        <label className={styles.label} htmlFor="password">
          Password
        </label>
        <input
          className={styles.input}
          id="password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
        />
      </div>

      {message === undefined ? null : (
        <p className={styles.error} role="alert">
          {message}
        </p>
      )}

      <button className={styles.submit} type="submit">
        Sign in
      </button>
    </form>
  );
}

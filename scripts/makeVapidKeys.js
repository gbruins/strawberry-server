// Prints a new VAPID key pair for Web Push (strawberry-server's VAPID_PUBLIC_KEY and
// VAPID_PRIVATE_KEY). One pair serves every tenant. Generate it once per environment and keep it:
// changing the pair orphans every saved browser subscription, since each one was made for the
// public key the storefront had at the time.
//   npm run make-vapid-keys
import { generateVAPIDKeys } from 'web-push';

const { publicKey, privateKey } = generateVAPIDKeys();

console.log(`VAPID_PUBLIC_KEY=${publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${privateKey}`);
console.log('VAPID_SUBJECT=mailto:<a contact address the push services can reach>');

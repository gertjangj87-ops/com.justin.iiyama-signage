import Homey from 'homey';
import { KeyStore } from './lib/adb/KeyStore.js';

const USERDATA_KEY_PATH = '/userdata/adb_rsa_key.pkcs8';

class IiyamaSignageApp extends Homey.App {
  private keyStore: KeyStore | null = null;

  async onInit(): Promise<void> {
    this.keyStore = new KeyStore({
      storage: this.homey.settings,
      fallbackFilePath: USERDATA_KEY_PATH,
      keyName: 'homey@iiyama-signage',
      log: (...args: unknown[]) => this.log(...args),
    });

    this.log('iiyama Digital Signage app initialized');
  }

  public getKeyStore(): KeyStore {
    if (!this.keyStore) {
      this.keyStore = new KeyStore({
        storage: this.homey.settings,
        fallbackFilePath: USERDATA_KEY_PATH,
        keyName: 'homey@iiyama-signage',
        log: (...args: unknown[]) => this.log(...args),
      });
    }
    return this.keyStore;
  }

  async onUninit(): Promise<void> {
    this.log('iiyama Digital Signage app shutting down');
  }
}

export = IiyamaSignageApp;

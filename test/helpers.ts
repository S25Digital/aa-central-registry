import axios from "axios";
import Logger from "pino";

import CentralRegistry from "../src/client";
import { ICache } from "../src/cache";
import config from "../src/config";

export function createMemoryCache(): ICache & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    set: async (key, value) => {
      store.set(key, value);
      return true;
    },
    get: async (key) => store.get(key) as string,
    remove: async (key) => store.delete(key),
  };
}

type ClientOptions = ConstructorParameters<typeof CentralRegistry>[0];

export function createClient(overrides: Partial<ClientOptions> = {}) {
  return new CentralRegistry({
    url: config.baseUrl,
    clientId: config.clientId,
    tokenUrl: config.tokenUrl,
    username: config.username,
    password: config.password,
    httpClient: axios.create(),
    cache: createMemoryCache(),
    logger: Logger({ level: "silent" }),
    ...overrides,
  });
}

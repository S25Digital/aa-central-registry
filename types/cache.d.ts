import { RedisClientType } from "redis";
export interface ICache {
    set(key: string, value: string, expiry?: number): Promise<boolean>;
    get(key: string): Promise<string | undefined | null>;
    remove(key: string): Promise<boolean>;
    setNX?(key: string, value: string, expiry: number): Promise<boolean>;
}
export declare const cache: ICache;
export declare function getRedisCacheObj(client: RedisClientType): ICache;

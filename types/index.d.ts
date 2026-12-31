import { AxiosInstance } from "axios";
import { ICache } from "./cache";
import CentralRegistry from "./client";
interface IOptions {
    cache?: ICache;
    loggerLevel?: "debug" | "info" | "error" | "silent";
    httpClient?: AxiosInstance;
}
export declare function getRedisCache(url: string): Promise<ICache>;
export default function getCRClient(options?: IOptions): CentralRegistry;
export {};

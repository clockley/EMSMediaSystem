module Ems.Account

open System
open System.Net.Http
open System.Net.Http.Headers
open System.Security.Cryptography
open System.Text
open System.Text.Json.Nodes
open Ems.Keyring

exception AccountError of int * string

let fail message = raise (AccountError(-32000, message))
let invalid () = raise (AccountError(-32602, "Invalid account parameters."))
let str (value: string) = JsonValue.Create(value) :> JsonNode
let number (value: int64) = JsonValue.Create(value) :> JsonNode
let flag (value: bool) = JsonValue.Create(value) :> JsonNode
let json pairs =
    let result = JsonObject()
    for (name: string, value: JsonNode) in pairs do result.Add(name, value)
    result :> JsonNode

let private field (node: JsonNode) (name: string) =
    try
        if isNull node || isNull node[name] then ""
        else
            let value = node[name].GetValue<string>()
            if isNull value then "" else value
    with _ -> ""
let private required (node: JsonNode) name limit =
    let value = field node name
    if String.IsNullOrWhiteSpace(value) || value.Length > limit then fail "Invalid account response."
    value

let private api = "https://auth-api.ems.church"
let private issuer = "https://clerk.ems.church"
let private verification = "https://accounts.ems.church/device"

type private Config = { Client: string; Device: string; Token: string }
type private Pending = {
    Code: string; UserCode: string; Expires: int64; Interval: int64; Next: int64
}

// The stdio loop serializes token rotation, polling, grants and logout.
// No Clerk token (including the polling credential) is returned over RPC.
type Account(http: HttpClient, keyring: IKeyring, profile: string, now: unit -> int64) =
    let service = NativeKeyring.ProfileService(profile, "auth")
    let mutable config: Config option = None
    let mutable pending: Pending option = None
    let mutable refresh: string option = None
    let mutable loaded = false
    let mutable access = ""
    let mutable accessExpiry = 0L
    let mutable session: JsonNode = null

    let store operation data =
        try
            if isNull service || isNull keyring then raise (InvalidOperationException())
            keyring.Access(service, "clerk-refresh-v1", operation, data)
        with _ -> fail "Unlock the OS keyring to access your EMS account."

    let load () =
        if not loaded then
            let bytes = store Operation.Get null
            if not (isNull bytes) then
                try
                    if bytes.Length = 0 || bytes.Length > 2500 then fail "Invalid saved EMS account. Sign out and try again."
                    refresh <- Some (Encoding.UTF8.GetString(bytes))
                finally CryptographicOperations.ZeroMemory(bytes)
            loaded <- true

    let clear () =
        session <- null
        pending <- None
        access <- ""
        accessExpiry <- 0L
        refresh <- None
        loaded <- true
        store Operation.Delete null |> ignore

    let request method' (url: string) fields bearer =
        use req = new HttpRequestMessage(method', url)
        if not (List.isEmpty fields) then req.Content <- new FormUrlEncodedContent(dict fields)
        if bearer <> "" then req.Headers.Authorization <- AuthenticationHeaderValue("Bearer", bearer)
        use res = http.SendAsync(req).GetAwaiter().GetResult()
        let bytes = res.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()
        try
            let status = int res.StatusCode
            if status = 429 then fail "Too many sign-in requests. Try again shortly."
            if status >= 500 then fail "EMS account service is unavailable. Try again shortly."
            if bytes.Length = 0 then
                status, null
            else
                try
                    status, JsonNode.Parse(ReadOnlySpan<byte>(bytes))
                with
                | :? System.Text.Json.JsonException when status = 401 || status = 204 -> status, null
        finally CryptographicOperations.ZeroMemory(bytes)

    let get url =
        let status, data = request HttpMethod.Get url [] ""
        if status <> 200 then fail "EMS account sign-in is unavailable."
        data

    let settings () =
        match config with
        | Some c -> c
        | None ->
            let client = required (get (api + "/v1/config")) "clientId" 256
            let metadata = get (issuer + "/.well-known/oauth-authorization-server")
            let endpoint name =
                let uri = Uri(required metadata name 512)
                if uri.GetLeftPart(UriPartial.Authority) <> issuer || uri.UserInfo <> "" then
                    fail "Invalid EMS sign-in endpoint."
                uri.AbsoluteUri
            let c = { Client = client; Device = endpoint "device_authorization_endpoint"; Token = endpoint "token_endpoint" }
            config <- Some c
            c

    let post url fields = request HttpMethod.Post url (("client_id", (settings()).Client) :: fields) ""
    let seconds limit (data: JsonNode) (name: string) =
        let value = data[name].GetValue<int64>()
        if value <= 0L || value > limit then fail "Invalid account expiration."
        value * 1000L

    let saveTokens data =
        let next = required data "refresh_token" 2500
        let token = required data "access_token" 4096
        let expires = now() + seconds 31536000L data "expires_in"
        let bytes = Encoding.UTF8.GetBytes(next)
        try
            if bytes.Length > 2500 then fail "Invalid account credential."
            store Operation.Set bytes |> ignore
        finally CryptographicOperations.ZeroMemory(bytes)
        refresh <- Some next
        loaded <- true
        access <- token
        accessExpiry <- expires
        session <- null

    let renew () =
        let status, data = post (settings()).Token [
            "grant_type", "refresh_token"; "refresh_token", refresh.Value
        ]
        if status = 200 then saveTokens data
        elif field data "error" = "invalid_grant" then clear()
        else fail "Could not refresh your EMS account. Try again shortly."

    let fetchSession () =
        let status, data = request HttpMethod.Post (api + "/v1/session") [] access
        if status = 401 then false
        elif status <> 200 then fail "Could not check your EMS account."
        else
            required data "userId" 128 |> ignore
            if data["expiresAt"].GetValue<int64>() <= now() then fail "Account access expired. Check your clock."
            session <- data
            true

    let expiry (node: JsonNode) = node["expiresAt"].GetValue<int64>()
    let grant (name: string) =
        if isNull session then null
        else
            match session["grants"] with
            | :? JsonObject as grants -> grants[name]
            | _ -> null

    let check force =
        load()
        let stale = isNull session || expiry session <= now() + 15000L ||
                    (["licensed_bible_translations"; "cloud_sync"] |> List.exists (fun name ->
                        let item = grant name
                        not (isNull item) && expiry item <= now() + 15000L))
        if refresh.IsSome && (force || stale) then
            session <- null
            let renewed = accessExpiry <= now() + 60000L
            if renewed then renew()
            if refresh.IsSome && not (fetchSession()) then
                if not renewed then renew()
                if refresh.IsSome && (renewed || not (fetchSession())) then clear()

    let describe () =
        if isNull session then json ["signedIn", flag false]
        else
            let enabled name = let item = grant name in not (isNull item) && expiry item > now()
            json [
                "signedIn", flag true; "userId", str (field session "userId"); "email", str (field session "email")
                "webBibles", flag (enabled "licensed_bible_translations"); "cloudSync", flag (enabled "cloud_sync")
            ]

    let waiting p =
        json [
            "pending", flag true; "userCode", str p.UserCode; "verificationUri", str verification
            "retryAfterMs", number (max 1L (p.Next - now())); "expiresAt", number p.Expires
        ]

    let start () =
        load()
        if refresh.IsSome then fail "Sign out before changing accounts."
        let status, data = post (settings()).Device [
            "scope", "openid email offline_access"; "resource", api
        ]
        if status <> 200 then fail "Could not start EMS sign-in. Check Clerk device authorization settings."
        if field data "verification_uri" <> verification then fail "Unexpected EMS verification page."
        let interval = if isNull data["interval"] then 5000L else seconds 300L data "interval"
        let p = {
            Code = required data "device_code" 2048; UserCode = required data "user_code" 32
            Expires = now() + seconds 86400L data "expires_in"; Interval = interval; Next = now() + interval
        }
        pending <- Some p
        waiting p

    let poll () =
        match pending with
        | None -> fail "Start sign-in first."
        | Some p when now() >= p.Expires ->
            pending <- None
            fail "Sign-in expired. Try again."
        | Some p when now() < p.Next -> waiting p
        | Some p ->
            let later interval =
                let next = { p with Interval = interval; Next = now() + interval }
                pending <- Some next
                waiting next
            later p.Interval |> ignore
            let status, data = post (settings()).Token [
                "grant_type", "urn:ietf:params:oauth:grant-type:device_code"; "device_code", p.Code
            ]
            if status = 200 then
                pending <- None
                saveTokens data
                check true
                describe()
            else
                match field data "error" with
                | "authorization_pending" -> later p.Interval
                | "slow_down" -> later (p.Interval + 5000L)
                | error ->
                    pending <- None
                    match error with
                    | "access_denied" -> fail "Sign-in was denied."
                    | "expired_token" -> fail "Sign-in expired. Try again."
                    | _ -> fail "EMS sign-in failed. Try again."

    member _.Dispatch(methodName, args: string list) =
        match methodName, args with
        | "auth.start", [] -> start()
        | "auth.poll", [] -> poll()
        | "auth.cancel", [] -> pending <- None; json ["pending", flag false]
        | ("auth.status" | "auth.refresh"), [] ->
            match pending with
            | Some p when p.Expires > now() -> waiting p
            | _ -> pending <- None; check (methodName = "auth.refresh"); describe()
        | "auth.grant", [("licensed_bible_translations" | "cloud_sync") as feature] ->
            check false
            if isNull session then raise (AccountError(-32002, "Sign in to ems.church in Preferences."))
            let item = grant feature
            if isNull item || expiry item <= now() then
                raise (AccountError(-32003, "Your EMS plan does not include this feature."))
            json ["token", str (required item "token" 2048); "expiresAt", number (expiry item)]
        | "auth.logout", [] ->
            // Revoke the opaque access token and its refresh grant where possible.
            // A network outage must never prevent local deletion.
            let revoked =
                try
                    load()
                    if refresh.IsSome && accessExpiry <= now() then renew()
                    refresh.IsNone || fst (request HttpMethod.Post (api + "/v1/logout") [] access) = 200
                with _ -> false
            clear()
            json ["signedIn", flag false; "revoked", flag revoked]
        | _ -> invalid()

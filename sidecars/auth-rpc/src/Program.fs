module Ems.AuthRpc

open System
open System.Net.Http
open System.Text.Json.Nodes
open Ems.Account
open Ems.Keyring

let respond (account: Account) (line: string) =
    let mutable id: JsonNode = null
    let reply key data = json ["jsonrpc", str "2.0"; "id", id; key, data]
    let error code message = reply "error" (json ["code", number code; "message", str message])
    try
        let request = JsonNode.Parse(line)
        if request["jsonrpc"].GetValue<string>() <> "2.0" then invalid()
        id <- number (request["id"].GetValue<int64>())
        let args =
            if isNull request["params"] then []
            else request["params"].AsArray() |> Seq.map (fun p -> p.GetValue<string>()) |> Seq.toList
        let methodName = request["method"].GetValue<string>()
        try reply "result" (account.Dispatch(methodName, args))
        with
        | AccountError(code, message) -> error (int64 code) message
        | _ -> error -32000L "Could not reach or verify the EMS account service."
    with _ -> error -32600L "Invalid account request."

[<EntryPoint>]
let main _ =
    Console.InputEncoding <- Text.UTF8Encoding(false)
    Console.OutputEncoding <- Text.UTF8Encoding(false)
    use handler = new SocketsHttpHandler(AllowAutoRedirect = false, UseCookies = false)
    use http = new HttpClient(handler, Timeout = TimeSpan.FromSeconds(10), MaxResponseContentBufferSize = 65536L)
    let account = Account(http, NativeKeyring.Create(), Environment.GetEnvironmentVariable("EMS_AUTH_PROFILE_DIR"),
                          fun () -> DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())
    let line = Text.StringBuilder()
    try
        let mutable ch = Console.Read()
        while ch >= 0 do
            if ch = 10 then
                let data = if line.Length > 4096 then "" else line.ToString()
                Console.WriteLine((respond account data).ToJsonString())
                line.Clear() |> ignore
            elif line.Length <= 4096 then line.Append(char ch) |> ignore
            ch <- Console.Read()
    with :? IO.IOException -> ()
    0

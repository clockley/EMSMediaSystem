module Ems.Tests

open System
open System.Net
open System.Net.Http
open System.Text
open System.Threading.Tasks
open Ems.Account
open Ems.Keyring
open Xunit

type Keyring() =
    let mutable stored: byte[] = null
    member _.Saved = if isNull stored then "" else Encoding.UTF8.GetString(stored)
    interface IKeyring with
        member _.Access(service, name, operation, data) =
            Assert.StartsWith("church.ems.auth.credentials.v1.", service)
            Assert.Equal("clerk-refresh-v1", name)
            match operation with
            | Operation.Set -> stored <- Array.copy data; null
            | Operation.Delete -> stored <- null; null
            | _ -> if isNull stored then null else Array.copy stored

type Clerk() =
    inherit HttpMessageHandler()
    member val Time = 1700000000000L with get, set
    member val Polls = 0 with get, set
    member val Renewals = 0 with get, set
    member val Checks = 0 with get, set
    member val Starts = 0 with get, set
    member val Error = "" with get, set
    member val Offline = false with get, set
    member val Paid = true with get, set
    member val AccessExpiresIn = 7200 with get, set
    member val SessionUnauthorizedCount = 0 with get, set
    member val RawPollBody = "" with get, set

    override this.SendAsync(req, _) =
        let reply status (body: string) =
            Task.FromResult(new HttpResponseMessage(enum<HttpStatusCode> status, Content = new StringContent(body)))
        let tokens () =
            reply 200 (sprintf """{"access_token":"private-access","expires_in":%d,"refresh_token":"private-refresh-%d"}""" this.AccessExpiresIn this.Renewals)
        let form () = req.Content.ReadAsStringAsync().Result
        if this.Offline then raise (HttpRequestException("private-network-error"))
        match req.RequestUri.AbsoluteUri with
        | "https://auth-api.ems.church/v1/config" -> reply 200 """{"clientId":"client_ems"}"""
        | "https://clerk.ems.church/.well-known/oauth-authorization-server" ->
            reply 200 """{"device_authorization_endpoint":"https://clerk.ems.church/oauth/device_authorization","token_endpoint":"https://clerk.ems.church/oauth/token"}"""
        | "https://clerk.ems.church/oauth/device_authorization" ->
            Assert.Contains("client_id=client_ems", form())
            Assert.Contains("offline_access", form())
            this.Starts <- this.Starts + 1
            reply 200 """{"device_code":"private-device","user_code":"ABCD-1234","verification_uri":"https://accounts.ems.church/device","interval":5,"expires_in":600}"""
        | "https://clerk.ems.church/oauth/token" when (form()).Contains("grant_type=refresh_token") ->
            Assert.Contains("refresh_token=private-refresh-" + string this.Renewals, form())
            this.Renewals <- this.Renewals + 1
            if this.Error = "invalid_grant" then reply 400 """{"error":"invalid_grant"}""" else tokens()
        | "https://clerk.ems.church/oauth/token" ->
            Assert.Contains("device_code=private-device", form())
            this.Polls <- this.Polls + 1
            if this.RawPollBody <> "" then reply 400 this.RawPollBody
            elif this.Error = "" then tokens()
            else reply 400 (sprintf """{"error":"%s","error_description":"private-details"}""" this.Error)
        | "https://auth-api.ems.church/v1/session" ->
            Assert.Equal("Bearer private-access", req.Headers.Authorization.ToString())
            this.Checks <- this.Checks + 1
            if this.SessionUnauthorizedCount > 0 then
                this.SessionUnauthorizedCount <- this.SessionUnauthorizedCount - 1
                reply 401 """{"error":"expired"}"""
            else
                let exp = this.Time + 300000L
                let grants =
                    if this.Paid then sprintf """{"licensed_bible_translations":{"token":"service-grant","expiresAt":%d}}""" exp
                    else "{}"
                reply 200 (sprintf """{"userId":"user_ems","email":"user@example.com","grants":%s,"expiresAt":%d}""" grants exp)
        | "https://auth-api.ems.church/v1/logout" ->
            Assert.Equal("Bearer private-access", req.Headers.Authorization.ToString())
            reply 200 """{"revoked":true}"""
        | _ -> failwith "Unexpected HTTP destination."

let create (http: HttpClient) ring (clerk: Clerk) =
    let account = Account(http, ring, Environment.CurrentDirectory, fun () -> clerk.Time)
    fun methodName args -> account.Dispatch("auth." + methodName, args)

let expectError code action =
    try action() |> ignore; failwith "Expected an account error"
    with AccountError(actual, message) ->
        Assert.Equal<int>(code, actual)
        Assert.DoesNotContain("private", message)

[<Fact>]
let ``one sign-in survives grant expiration, access token rotation and restart`` () =
    use clerk = new Clerk()
    use http = new HttpClient(clerk)
    let ring = Keyring()
    let call = create http ring clerk
    expectError -32002 (fun () -> call "grant" ["licensed_bible_translations"])
    let start = call "start" []
    Assert.DoesNotContain("private", start.ToJsonString())
    Assert.Equal("ABCD-1234", start["userCode"].GetValue<string>())
    call "poll" [] |> ignore
    Assert.Equal(0, clerk.Polls)
    clerk.Time <- clerk.Time + 5000L
    let status = call "poll" []
    Assert.True(status["webBibles"].GetValue<bool>())
    Assert.DoesNotContain("private", status.ToJsonString())
    Assert.DoesNotContain("service-grant", status.ToJsonString())
    Assert.Equal("private-refresh-0", ring.Saved)
    expectError -32003 (fun () -> call "grant" ["cloud_sync"])
    let grant useAccount =
        let value: System.Text.Json.Nodes.JsonNode = useAccount "grant" ["licensed_bible_translations"]
        Assert.Equal("service-grant", value["token"].GetValue<string>())
    grant call
    Assert.Equal(1, clerk.Checks)
    clerk.Time <- clerk.Time + 301000L
    grant call
    Assert.Equal(2, clerk.Checks)
    Assert.Equal(0, clerk.Renewals)
    clerk.Time <- clerk.Time + 7200000L
    grant call
    Assert.Equal("private-refresh-1", ring.Saved)
    let restarted = create http ring clerk
    grant restarted
    Assert.Equal("private-refresh-2", ring.Saved)
    Assert.Equal(1, clerk.Starts)
    Assert.Equal(1, clerk.Polls)
    clerk.Paid <- false
    restarted "refresh" [] |> ignore
    expectError -32003 (fun () -> restarted "grant" ["licensed_bible_translations"])
    let logout = restarted "logout" []
    Assert.True(logout["revoked"].GetValue<bool>())
    Assert.Empty(ring.Saved)
    expectError -32002 (fun () -> restarted "grant" ["licensed_bible_translations"])

[<Fact>]
let ``polling respects slow down, denial, cancellation and expiry`` () =
    use clerk = new Clerk()
    use http = new HttpClient(clerk)
    let call = create http (Keyring()) clerk
    call "start" [] |> ignore
    clerk.Error <- "slow_down"
    clerk.Time <- clerk.Time + 5000L
    let wait = call "poll" []
    Assert.Equal(10000L, wait["retryAfterMs"].GetValue<int64>())
    clerk.Time <- clerk.Time + 5000L
    call "poll" [] |> ignore
    Assert.Equal(1, clerk.Polls)
    clerk.Time <- clerk.Time + 5000L
    clerk.Error <- "access_denied"
    expectError -32000 (fun () -> call "poll" [])
    call "start" [] |> ignore
    call "cancel" [] |> ignore
    expectError -32000 (fun () -> call "poll" [])
    call "start" [] |> ignore
    clerk.Time <- clerk.Time + 601000L
    expectError -32000 (fun () -> call "poll" [])
    Assert.Equal(2, clerk.Polls)

[<Theory>]
[<InlineData(true)>]
[<InlineData(false)>]
let ``offline logout and revoked refresh both clear local credentials`` offline =
    use clerk = new Clerk()
    use http = new HttpClient(clerk)
    let ring = Keyring()
    let call = create http ring clerk
    call "start" [] |> ignore
    clerk.Time <- clerk.Time + 5000L
    call "poll" [] |> ignore
    clerk.Offline <- offline
    clerk.Error <- "invalid_grant"
    if offline then
        let logout = call "logout" []
        Assert.False(logout["revoked"].GetValue<bool>())
    else
        clerk.Time <- clerk.Time + 7300000L
        expectError -32002 (fun () -> call "grant" ["licensed_bible_translations"])
    Assert.Empty(ring.Saved)

[<Fact>]
let ``a temporary outage blocks expired grants but keeps the login for automatic retry`` () =
    use clerk = new Clerk()
    use http = new HttpClient(clerk)
    let ring = Keyring()
    let call = create http ring clerk
    call "start" [] |> ignore
    clerk.Time <- clerk.Time + 5000L
    call "poll" [] |> ignore
    clerk.Offline <- true
    clerk.Time <- clerk.Time + 301000L
    Assert.Throws<HttpRequestException>(fun () -> call "grant" ["licensed_bible_translations"] |> ignore) |> ignore
    Assert.Equal("private-refresh-0", ring.Saved)
    clerk.Offline <- false
    let restored = call "grant" ["licensed_bible_translations"]
    Assert.Equal("service-grant", restored["token"].GetValue<string>())
    Assert.Equal(1, clerk.Starts)

[<Fact>]
let ``multi-day access token lifetime is accepted and 401 session recovers via one renew`` () =
    use clerk = new Clerk()
    clerk.AccessExpiresIn <- 604800
    use http = new HttpClient(clerk)
    let ring = Keyring()
    let call = create http ring clerk
    call "start" [] |> ignore
    clerk.Time <- clerk.Time + 5000L
    let initial = call "poll" []
    Assert.True(initial["signedIn"].GetValue<bool>())
    Assert.Equal("private-refresh-0", ring.Saved)
    // Early server-side 401 while local accessExpiry still has days left triggers one renew and succeeds.
    clerk.SessionUnauthorizedCount <- 1
    let recovered = call "refresh" []
    Assert.True(recovered["signedIn"].GetValue<bool>())
    Assert.Equal(1, clerk.Renewals)
    Assert.Equal("private-refresh-1", ring.Saved)
    // Persistent 401 even after renew clears the keyring and rejects grants with -32002.
    clerk.SessionUnauthorizedCount <- 2
    clerk.Time <- clerk.Time + 301000L
    expectError -32002 (fun () -> call "grant" ["licensed_bible_translations"])
    Assert.Equal(2, clerk.Renewals)
    Assert.Empty(ring.Saved)

[<Fact>]
let ``non-200 poll response without error field clears pending sign-in cleanly`` () =
    use clerk = new Clerk()
    clerk.RawPollBody <- "{}"
    use http = new HttpClient(clerk)
    let call = create http (Keyring()) clerk
    call "start" [] |> ignore
    clerk.Time <- clerk.Time + 5000L
    expectError -32000 (fun () -> call "poll" [])
    // Pending should be cleared, so another poll asks to start sign-in first.
    expectError -32000 (fun () -> call "poll" [])
    Assert.Equal(1, clerk.Polls)

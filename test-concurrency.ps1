param(
    [Parameter(Mandatory = $true)]
    [ValidateRange(1, 2147483647)]
    [int]$SeatId,

    [ValidateRange(1, 1000)]
    [int]$RequestCount = 100,

    [string]$BaseUrl = "http://localhost:3000",

    [switch]$ConfirmTestDatabase
)

if (-not $ConfirmTestDatabase) {
    throw "This script sends many requests. Start the API against ticket_booking_test and rerun with -ConfirmTestDatabase."
}

$health = Invoke-RestMethod -Uri "$BaseUrl/health/db" -Method Get
if ($health.database -ne "ticket_booking_test") {
    throw "Refusing to run: API is connected to '$($health.database)', not ticket_booking_test."
}

$jobs = 1..$RequestCount | ForEach-Object {
    $userNumber = $_

    Start-Job -ArgumentList $BaseUrl, $SeatId, $userNumber -ScriptBlock {
        param($BaseUrl, $SeatId, $userNumber)

        $body = @{
            user_email = "loadtest$userNumber@example.com"
        } | ConvertTo-Json

        try {
            $response = Invoke-WebRequest `
                -Uri "$BaseUrl/seats/$SeatId/hold" `
                -Method Post `
                -ContentType "application/json" `
                -Body $body `
                -UseBasicParsing

            [PSCustomObject]@{
                User   = $userNumber
                Status = [int]$response.StatusCode
            }
        }
        catch {
            $statusCode = 0
            if ($_.Exception.Response) {
                $statusCode = [int]$_.Exception.Response.StatusCode
            }

            [PSCustomObject]@{
                User   = $userNumber
                Status = $statusCode
            }
        }
    }
}

$results = $jobs | Receive-Job -Wait -AutoRemoveJob

Write-Host "`nResults by HTTP status:"
$results |
    Group-Object Status |
    Select-Object @{Name = "Status"; Expression = { $_.Name }},
                  @{Name = "Count"; Expression = { $_.Count }} |
    Format-Table -AutoSize

Write-Host "Total requests: $($results.Count)"

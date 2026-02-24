<?php
declare(strict_types=1);

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store, no-cache, must-revalidate, max-age=0');
header('Pragma: no-cache');

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    http_response_code(405);
    echo json_encode([
        'ok' => false,
        'error' => 'Method Not Allowed'
    ], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

$rawBody = file_get_contents('php://input');
if ($rawBody === false) {
    http_response_code(400);
    echo json_encode([
        'ok' => false,
        'error' => 'Body read failed'
    ], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

if (strlen($rawBody) > 200000) {
    http_response_code(413);
    echo json_encode([
        'ok' => false,
        'error' => 'Payload too large'
    ], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

$decoded = json_decode($rawBody, true);
if (!is_array($decoded)) {
    http_response_code(400);
    echo json_encode([
        'ok' => false,
        'error' => 'Invalid JSON'
    ], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

$event = isset($decoded['event']) ? (string)$decoded['event'] : 'unknown';
$sessionId = isset($decoded['sessionId']) ? (string)$decoded['sessionId'] : null;
$clientTs = isset($decoded['clientTs']) ? (string)$decoded['clientTs'] : null;
$snapshot = $decoded['snapshot'] ?? null;
$payload = $decoded['payload'] ?? null;

$serverEntry = [
    'serverTs' => gmdate('c'),
    'event' => substr($event, 0, 120),
    'sessionId' => $sessionId ? substr($sessionId, 0, 200) : null,
    'clientTs' => $clientTs ? substr($clientTs, 0, 80) : null,
    'ip' => $_SERVER['REMOTE_ADDR'] ?? null,
    'forwardedFor' => $_SERVER['HTTP_X_FORWARDED_FOR'] ?? null,
    'requestUri' => $_SERVER['REQUEST_URI'] ?? null,
    'referer' => $_SERVER['HTTP_REFERER'] ?? null,
    'userAgent' => $_SERVER['HTTP_USER_AGENT'] ?? null,
    'snapshot' => $snapshot,
    'payload' => $payload
];

$line = json_encode($serverEntry, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
if ($line === false) {
    http_response_code(500);
    echo json_encode([
        'ok' => false,
        'error' => 'Log encode failed'
    ], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

$logDirs = [
    dirname(__DIR__) . '/logs'
];

$writtenPath = null;
foreach ($logDirs as $dir) {
    if (!is_dir($dir) && !@mkdir($dir, 0775, true)) {
        continue;
    }

    if (!is_writable($dir)) {
        continue;
    }

    $target = rtrim($dir, '/\\') . '/client-events.log';
    $result = @file_put_contents($target, $line . PHP_EOL, FILE_APPEND | LOCK_EX);
    if ($result !== false) {
        $writtenPath = $target;
        break;
    }
}

if ($writtenPath === null) {
    http_response_code(500);
    echo json_encode([
        'ok' => false,
        'error' => 'Log write failed'
    ], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

echo json_encode([
    'ok' => true,
    'written' => basename($writtenPath)
], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);

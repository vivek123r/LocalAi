import CryptoKit
import Foundation
import ImageIO
import PDFKit
import PhotosUI
import React
import AVFoundation
import UIKit
import UniformTypeIdentifiers
import Vision

private let documentLimit = 5 * 1024 * 1024
private let imdIndex = "https://mausam.imd.gov.in/responsive/all_india_forcast_bulletin.php"

private func mediaError(_ message: String) -> NSError {
  NSError(domain: "VerdantMedia", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
}

private func publicHTTPS(_ url: URL) -> Bool {
  guard url.scheme == "https", let host = url.host, url.user == nil, url.password == nil,
        url.port == nil || url.port == 443, url.fragment == nil,
        url.absoluteString.utf8.count <= 2048,
        host.range(of: #"^[a-zA-Z0-9][a-zA-Z0-9.-]*\.[a-zA-Z][a-zA-Z0-9-]*$"#,
                   options: .regularExpression) != nil,
        host.range(of: #"(?:^|\.)(localhost|local|internal|test|invalid|onion|home|lan)$"#,
                   options: [.regularExpression, .caseInsensitive]) == nil else { return false }
  var addresses: UnsafeMutablePointer<addrinfo>?
  guard getaddrinfo(host, nil, nil, &addresses) == 0, let first = addresses else { return false }
  defer { freeaddrinfo(first) }
  var next: UnsafeMutablePointer<addrinfo>? = first
  while let item = next {
    guard let address = item.pointee.ai_addr else { return false }
    if item.pointee.ai_family == AF_INET {
      let ip = address.withMemoryRebound(to: sockaddr_in.self, capacity: 1) {
        UInt32(bigEndian: $0.pointee.sin_addr.s_addr)
      }
      let a = ip >> 24, b = (ip >> 16) & 255
      if a == 0 || a == 10 || a == 127 || a >= 224 || (a == 100 && (64...127).contains(b))
        || (a == 169 && b == 254) || (a == 172 && (16...31).contains(b))
        || (a == 192 && (b == 0 || b == 168)) || (a == 198 && (b == 18 || b == 19)) { return false }
    } else if item.pointee.ai_family == AF_INET6 {
      let ip = address.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { $0.pointee.sin6_addr }
      let prefix = withUnsafeBytes(of: ip) { Array($0.prefix(4)) }
      // Accept only global unicast IPv6. IPv4-mapped and local addresses are outside this range.
      if prefix[0] & 0xe0 != 0x20 || prefix == [0x20, 0x01, 0x0d, 0xb8] { return false }
    } else { return false }
    next = item.pointee.ai_next
  }
  return true
}

private final class DocumentRequest: NSObject, URLSessionDataDelegate {
  private let validators: [String: Any]?
  private let completion: (Result<(Data, HTTPURLResponse), Error>) -> Void
  private var body = Data()
  private var response: HTTPURLResponse?
  private var redirects = 0
  private var failure: Error?

  init(validators: [String: Any]? = nil, completion: @escaping (Result<(Data, HTTPURLResponse), Error>) -> Void) {
    self.validators = validators
    self.completion = completion
  }

  private func request(_ url: URL) -> URLRequest {
    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
    if validators?["location"] as? String == url.absoluteString {
      for (key, field) in [("etag", "If-None-Match"), ("modified", "If-Modified-Since")] {
        if let value = validators?[key] as? String, value.utf8.count <= 512,
           value.rangeOfCharacter(from: .controlCharacters) == nil {
          request.setValue(value, forHTTPHeaderField: field)
        }
      }
    }
    return request
  }

  func start(_ url: URL) {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.httpShouldSetCookies = false
    configuration.httpCookieStorage = nil
    configuration.urlCredentialStorage = nil
    configuration.timeoutIntervalForRequest = 12
    configuration.timeoutIntervalForResource = 25
    URLSession(configuration: configuration, delegate: self, delegateQueue: nil).dataTask(with: request(url)).resume()
  }

  func urlSession(_ session: URLSession, task: URLSessionTask,
                  willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                  completionHandler: @escaping (URLRequest?) -> Void) {
    redirects += 1
    guard redirects <= 4, let url = request.url, publicHTTPS(url) else {
      failure = mediaError("The document source redirected to an unsupported address.")
      completionHandler(nil)
      return
    }
    completionHandler(self.request(url))
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive candidate: URLResponse,
                  completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
    guard let http = candidate as? HTTPURLResponse,
          http.statusCode == 200 || (http.statusCode == 304 && validators != nil),
          candidate.expectedContentLength <= Int64(documentLimit) else {
      failure = failure ?? mediaError("The document is unavailable or exceeds 5 MiB.")
      completionHandler(.cancel)
      return
    }
    response = http
    completionHandler(.allow)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    if body.count + data.count <= documentLimit { body.append(data) }
    else {
      failure = mediaError("The document exceeds 5 MiB.")
      dataTask.cancel()
    }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    defer { session.finishTasksAndInvalidate() }
    if let error = failure ?? error { completion(.failure(error)); return }
    guard let response = response, response.url != nil else {
      completion(.failure(mediaError("No document was returned."))); return
    }
    completion(.success((body, response)))
  }
}

@objc(VerdantMedia)
final class VerdantMedia: NSObject, UIDocumentPickerDelegate, PHPickerViewControllerDelegate,
    UIImagePickerControllerDelegate, UINavigationControllerDelegate, AVSpeechSynthesizerDelegate {
  private var documentCompletion: ((URL?) -> Void)?
  private var photoCompletion: ((PHPickerResult?) -> Void)?
  private var cameraCompletion: ((UIImage?) -> Void)?
  private let speech = AVSpeechSynthesizer()
  private var utterance: AVSpeechUtterance?
  private var speechCompletion: RCTPromiseResolveBlock?
  private var recorder: AVAudioRecorder?

  private func localVoice() -> AVSpeechSynthesisVoice? {
    let compact = AVSpeechSynthesisVoice.speechVoices().filter { $0.quality == .default && $0.identifier.hasPrefix("com.apple.") }
    let language = Locale.preferredLanguages.first ?? "en"
    return compact.first { $0.language == language }
      ?? compact.first { $0.language.split(separator: "-").first == language.split(separator: "-").first }
      ?? compact.first { $0.language == "en-US" }
  }

  @objc(hasOfflineVoice:reject:)
  func hasOfflineVoice(_ resolve: @escaping RCTPromiseResolveBlock, reject: RCTPromiseRejectBlock) {
    DispatchQueue.main.async { resolve(self.localVoice() != nil) }
  }

  @objc(speakOffline:resolve:reject:)
  func speakOffline(_ text: String, resolve: @escaping RCTPromiseResolveBlock, reject: RCTPromiseRejectBlock) {
    DispatchQueue.main.async {
      self.endSpeech()
      guard self.recorder == nil, let voice = self.localVoice() else { resolve(false); return }
      let item = AVSpeechUtterance(string: text)
      item.voice = voice
      self.speech.usesApplicationAudioSession = false
      self.speech.delegate = self
      self.utterance = item
      self.speechCompletion = resolve
      self.speech.speak(item)
    }
  }

  private func endSpeech() {
    let completion = speechCompletion
    speechCompletion = nil
    utterance = nil
    speech.stopSpeaking(at: .immediate)
    completion?(false)
  }

  @objc func stopOfflineSpeech() {
    DispatchQueue.main.async { self.endSpeech() }
  }

  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish item: AVSpeechUtterance) {
    settleSpeech(item, completed: true)
  }

  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel item: AVSpeechUtterance) {
    settleSpeech(item, completed: false)
  }

  private func settleSpeech(_ item: AVSpeechUtterance, completed: Bool) {
    DispatchQueue.main.async {
      guard self.utterance === item else { return }
      let completion = self.speechCompletion
      self.utterance = nil
      self.speechCompletion = nil
      completion?(completed)
    }
  }

  @objc(startVoiceRecording:reject:)
  func startVoiceRecording(_ resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
    AVAudioSession.sharedInstance().requestRecordPermission { granted in
      DispatchQueue.main.async {
        guard granted else { reject("microphone", "Microphone permission is required for offline transcription.", nil); return }
        guard self.recorder == nil else { reject("recording", "Already recording.", nil); return }
        self.endSpeech()
        let session = AVAudioSession.sharedInstance()
        let path = FileManager.default.temporaryDirectory.appendingPathComponent("verdant-recording-\(UUID().uuidString).wav")
        do {
          try session.setCategory(.record, mode: .measurement)
          try session.setActive(true)
          let recording = try AVAudioRecorder(url: path, settings: [
            AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 16000,
            AVNumberOfChannelsKey: 1, AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsBigEndianKey: false, AVLinearPCMIsFloatKey: false,
          ])
          guard recording.record(forDuration: 60) else { throw mediaError("Could not start the microphone.") }
          self.recorder = recording
          resolve(nil)
        } catch {
          self.restoreAudioSession()
          try? FileManager.default.removeItem(at: path)
          reject("recording", error.localizedDescription, error)
        }
      }
    }
  }

  private func restoreAudioSession() {
    let session = AVAudioSession.sharedInstance()
    try? session.setActive(false, options: .notifyOthersOnDeactivation)
    try? session.setCategory(.ambient)
  }

  @objc(finishVoiceRecording:resolve:reject:)
  func finishVoiceRecording(_ discard: Bool, resolve: @escaping RCTPromiseResolveBlock, reject: RCTPromiseRejectBlock) {
    DispatchQueue.main.async {
      guard let recording = self.recorder else { resolve(nil); return }
      self.recorder = nil
      recording.stop()
      self.restoreAudioSession()
      if discard { try? FileManager.default.removeItem(at: recording.url) }
      resolve(discard ? nil : recording.url.path)
    }
  }

  @objc static func requiresMainQueueSetup() -> Bool { false }

  @objc(deviceMemoryMegabytes:reject:)
  func deviceMemoryMegabytes(_ resolve: RCTPromiseResolveBlock, reject: RCTPromiseRejectBlock) {
    resolve(NSNumber(value: ProcessInfo.processInfo.physicalMemory / (1024 * 1024)))
  }

  @objc(startModelDownload:address:bytes:sha256:resolve:reject:)
  func startModelDownload(_ name: String, address: String, bytes: NSNumber, sha256: String,
                          resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
    ModelDownloads.shared.start(name: name, address: address, bytes: bytes.int64Value, sha256: sha256) { error in
      if let error = error { reject("model_download", error.localizedDescription, error) }
      else { resolve(nil) }
    }
  }

  @objc(modelDownloadStatus:resolve:reject:)
  func modelDownloadStatus(_ name: String, resolve: @escaping RCTPromiseResolveBlock, reject: RCTPromiseRejectBlock) {
    ModelDownloads.shared.status(name: name) { resolve($0) }
  }

  @objc(stopModelDownload:discard:resolve:reject:)
  func stopModelDownload(_ name: String, discard: Bool, resolve: @escaping RCTPromiseResolveBlock,
                         reject: @escaping RCTPromiseRejectBlock) {
    ModelDownloads.shared.stop(name: name, discard: discard) { error in
      if let error = error { reject("model_download", error.localizedDescription, error) }
      else { resolve(nil) }
    }
  }

  private func presenter() -> UIViewController? {
    let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
      .first { $0.activationState == .foregroundActive }
    var view = scene?.windows.first(where: { $0.isKeyWindow })?.rootViewController
      ?? (UIApplication.shared.delegate as? AppDelegate)?.window?.rootViewController
    while let next = view?.presentedViewController { view = next }
    return view
  }

  @objc(pickDocument:reject:)
  func pickDocument(_ resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
    DispatchQueue.main.async {
      guard self.documentCompletion == nil, let view = self.presenter() else {
        reject("document_picker", "The document picker is unavailable.", nil); return
      }
      self.documentCompletion = { url in
        guard let url = url else { resolve(nil); return }
        DispatchQueue.global(qos: .userInitiated).async {
          let accessing = url.startAccessingSecurityScopedResource()
          defer { if accessing { url.stopAccessingSecurityScopedResource() } }
          do {
            let handle = try FileHandle(forReadingFrom: url)
            defer { try? handle.close() }
            var data = Data()
            while let bytes = try handle.read(upToCount: 16384), !bytes.isEmpty {
              guard data.count + bytes.count <= documentLimit else { throw mediaError("The document exceeds 5 MiB.") }
              data.append(bytes)
            }
            resolve(try self.stage(data, title: url.lastPathComponent, mime: nil))
          } catch { reject("document_import", error.localizedDescription, error) }
        }
      }
      let markdown = UTType(filenameExtension: "md") ?? .plainText
      let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.plainText, markdown, .pdf, .image, .json], asCopy: false)
      picker.delegate = self
      view.present(picker, animated: true)
    }
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    let complete = documentCompletion; documentCompletion = nil; complete?(urls.first)
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    let complete = documentCompletion; documentCompletion = nil; complete?(nil)
  }

  @objc(samplePhoto:reject:)
  func samplePhoto(_ resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
    pickPhoto(reject: reject) { result in
      guard let provider = result?.itemProvider else { resolve(nil); return }
      provider.loadFileRepresentation(forTypeIdentifier: UTType.image.identifier) { url, _ in
        guard let url = url, let image = self.thumbnail(url, size: 32),
              let color = self.sample(image) else {
          reject("photo_sample", "This photo could not be sampled.", nil); return
        }
        resolve(color)
      }
    }
  }

  @objc(pickVisionPhoto:reject:)
  func pickVisionPhoto(_ resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
    pickPhoto(reject: reject) { result in
      guard let provider = result?.itemProvider else { resolve(nil); return }
      provider.loadFileRepresentation(forTypeIdentifier: UTType.image.identifier) { url, _ in
        guard let url = url, let image = self.thumbnail(url, size: 1536) else {
          reject("vision_photo", "This photo could not be prepared.", nil); return
        }
        do {
          resolve(try self.saveVisionPhoto(UIImage(cgImage: image)))
        } catch { reject("vision_photo", error.localizedDescription, error) }
      }
    }
  }

  private func saveVisionPhoto(_ image: UIImage) throws -> String {
    guard let jpeg = image.jpegData(compressionQuality: 0.84) else { throw mediaError("This photo could not be prepared.") }
    let file = FileManager.default.temporaryDirectory.appendingPathComponent("verdant-vision-\(UUID().uuidString).jpg")
    try jpeg.write(to: file, options: .atomic)
    return file.path
  }

  @objc(captureVisionPhoto:reject:)
  func captureVisionPhoto(_ resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
    DispatchQueue.main.async {
      guard UIImagePickerController.isSourceTypeAvailable(.camera) else {
        reject("camera", "A camera is unavailable on this device.", nil); return
      }
      AVCaptureDevice.requestAccess(for: .video) { granted in
        DispatchQueue.main.async {
          guard granted else { reject("camera", "Allow camera access in Settings to take a photo.", nil); return }
          guard self.cameraCompletion == nil, let view = self.presenter() else {
            reject("camera", "Could not open the camera.", nil); return
          }
          self.cameraCompletion = { image in
            guard let image = image else { resolve(nil); return }
            let scale = min(1, 1536 / max(image.size.width, image.size.height))
            let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
            let format = UIGraphicsImageRendererFormat()
            format.scale = 1
            let thumbnail = UIGraphicsImageRenderer(size: size, format: format).image { _ in
              image.draw(in: CGRect(origin: .zero, size: size))
            }
            do { resolve(try self.saveVisionPhoto(thumbnail)) }
            catch { reject("camera", error.localizedDescription, error) }
          }
          let picker = UIImagePickerController()
          picker.sourceType = .camera
          picker.delegate = self
          view.present(picker, animated: true)
        }
      }
    }
  }

  func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
    finishCamera(picker, image: nil)
  }

  func imagePickerController(_ picker: UIImagePickerController,
      didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
    finishCamera(picker, image: info[.originalImage] as? UIImage)
  }

  private func finishCamera(_ picker: UIImagePickerController, image: UIImage?) {
    let completion = cameraCompletion
    cameraCompletion = nil
    picker.dismiss(animated: true) { completion?(image) }
  }

  @objc(stageVisionPhoto:title:resolve:reject:)
  func stageVisionPhoto(_ path: String, title: String, resolve: @escaping RCTPromiseResolveBlock,
      reject: @escaping RCTPromiseRejectBlock) {
    DispatchQueue.global(qos: .userInitiated).async {
      do {
        let photo = URL(fileURLWithPath: path)
        guard photo.deletingLastPathComponent().standardizedFileURL.path == FileManager.default.temporaryDirectory.standardizedFileURL.path,
              photo.lastPathComponent.range(of: #"^verdant-vision-[a-fA-F0-9-]+\.jpg$"#, options: .regularExpression) != nil else {
          throw mediaError("Choose a local attachment.")
        }
        resolve(try self.stage(Data(contentsOf: photo, options: .mappedIfSafe), title: title, mime: nil))
      } catch { reject("photo_ocr", error.localizedDescription, error) }
    }
  }

  private func thumbnail(_ url: URL, size: Int) -> CGImage? {
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
    return CGImageSourceCreateThumbnailAtIndex(source, 0, [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: size,
    ] as CFDictionary)
  }

  private func pickPhoto(reject: @escaping RCTPromiseRejectBlock, completion: @escaping (PHPickerResult?) -> Void) {
    DispatchQueue.main.async {
      guard self.photoCompletion == nil, let view = self.presenter() else {
        reject("photo_picker", "The photo picker is unavailable.", nil); return
      }
      self.photoCompletion = completion
      var config = PHPickerConfiguration()
      config.filter = .images
      config.selectionLimit = 1
      config.preferredAssetRepresentationMode = .current
      let picker = PHPickerViewController(configuration: config)
      picker.delegate = self
      view.present(picker, animated: true)
    }
  }

  func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
    picker.dismiss(animated: true)
    let complete = photoCompletion; photoCompletion = nil; complete?(results.first)
  }

  private func sample(_ image: CGImage) -> [String: String]? {
    var pixels = [UInt8](repeating: 0, count: 32 * 32 * 4)
    let rendered = pixels.withUnsafeMutableBytes { buffer -> Bool in
      guard let space = CGColorSpace(name: CGColorSpace.sRGB),
            let context = CGContext(data: buffer.baseAddress, width: 32, height: 32, bitsPerComponent: 8,
                                    bytesPerRow: 128, space: space,
                                    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue)
      else { return false }
      context.draw(image, in: CGRect(x: 0, y: 0, width: 32, height: 32))
      return true
    }
    guard rendered else { return nil }
    var bins: [Int: (red: Int, green: Int, blue: Int, weight: Int)] = [:]
    for index in stride(from: 0, to: pixels.count, by: 4) where pixels[index + 3] >= 240 {
      let r = Int(pixels[index]), g = Int(pixels[index + 1]), b = Int(pixels[index + 2])
      let weight = 1 + (max(r, g, b) - min(r, g, b)) / 40
      let key = (r / 64) * 16 + (g / 64) * 4 + b / 64
      let bin = bins[key] ?? (0, 0, 0, 0)
      bins[key] = (bin.red + r * weight, bin.green + g * weight, bin.blue + b * weight, bin.weight + weight)
    }
    let colors = bins.sorted {
      $0.value.weight == $1.value.weight ? $0.key < $1.key : $0.value.weight > $1.value.weight
    }.map { bin in
      (bin.value.red / bin.value.weight, bin.value.green / bin.value.weight, bin.value.blue / bin.value.weight)
    }
    guard let first = colors.first else { return nil }
    let second = colors.dropFirst().first {
      abs(first.0 - $0.0) + abs(first.1 - $0.1) + abs(first.2 - $0.2) >= 96
    }
    func hex(_ rgb: (Int, Int, Int)) -> String { String(format: "#%02X%02X%02X", rgb.0, rgb.1, rgb.2) }
    var palette = ["accent": hex(first)]
    if let second = second { palette["secondary"] = hex(second) }
    return palette
  }

  @objc(stageNote:title:resolve:reject:)
  func stageNote(_ text: String, title: String, resolve: @escaping RCTPromiseResolveBlock,
                 reject: @escaping RCTPromiseRejectBlock) {
    DispatchQueue.global(qos: .userInitiated).async {
      do { resolve(try self.stage(Data(text.utf8), title: title, mime: "text/plain")) }
      catch { reject("document_note", error.localizedDescription, error) }
    }
  }

  @objc(fetchDocument:resolve:reject:)
  func fetchDocument(_ address: String, resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
    DispatchQueue.global(qos: .userInitiated).async {
      guard let url = URL(string: address), publicHTTPS(url) else {
        reject("document_url", "Enter a public HTTPS document URL.", nil); return
      }
      DocumentRequest { result in
        do {
          let (data, response) = try result.get()
          guard let source = response.url else { throw mediaError("Missing source URL.") }
          var document = try self.stage(data, title: source.lastPathComponent, mime: response.mimeType)
          document["fetchedFrom"] = source.absoluteString
          resolve(document)
        } catch { reject("document_fetch", error.localizedDescription, error) }
      }.start(url)
    }
  }

  @objc(fetchConditional:validators:resolve:reject:)
  func fetchConditional(_ address: String, validators: [String: Any]?,
                        resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
    DispatchQueue.global(qos: .userInitiated).async {
      guard let url = URL(string: address), publicHTTPS(url) else {
        reject("document_url", "Enter a public HTTPS document URL.", nil); return
      }
      DocumentRequest(validators: validators) { result in
        do {
          let (data, response) = try result.get()
          guard let source = response.url else { throw mediaError("Missing source URL.") }
          var fields = ["location": source.absoluteString]
          fields["etag"] = response.value(forHTTPHeaderField: "ETag")
          fields["modified"] = response.value(forHTTPHeaderField: "Last-Modified")
          if response.statusCode == 304 {
            guard validators?["location"] as? String == source.absoluteString else {
              throw mediaError("The source returned an unexpected response.")
            }
            resolve(["notModified": true, "validators": fields])
          } else {
            var document = try self.stage(data, title: source.lastPathComponent, mime: response.mimeType)
            document["fetchedFrom"] = source.absoluteString
            resolve(["notModified": false, "document": document, "validators": fields])
          }
        } catch { reject("document_fetch", error.localizedDescription, error) }
      }.start(url)
    }
  }

  @objc(fetchImdIndex:reject:)
  func fetchImdIndex(_ resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
    DispatchQueue.global(qos: .userInitiated).async {
      guard let url = URL(string: imdIndex), publicHTTPS(url) else {
        reject("imd_index", "The official IMD index is unavailable.", nil); return
      }
      DocumentRequest { result in
        do {
          let (data, response) = try result.get()
          guard response.url?.absoluteString == imdIndex, data.count <= 512 * 1024,
                let text = String(data: data, encoding: .utf8) else { throw mediaError("The official IMD index changed.") }
          resolve(text)
        } catch { reject("imd_index", error.localizedDescription, error) }
      }.start(url)
    }
  }

  private func stage(_ data: Data, title: String, mime: String?) throws -> [String: Any] {
    guard !data.isEmpty, data.count <= documentLimit else { throw mediaError("The document is empty or exceeds 5 MiB.") }
    var pages: [[String: String]] = []
    var sourceTitle = title
    var published: String?
    if mime == nil && (title as NSString).pathExtension.lowercased() == "json" {
      guard let pack = try JSONSerialization.jsonObject(with: data) as? [String: Any],
            pack["format"] as? String == "verdant-knowledge-pack-v1",
            let name = pack["title"] as? String, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
            let entries = pack["entries"] as? [[String: Any]], (1...80).contains(entries.count) else {
        throw mediaError("This is not a Verdant knowledge pack.")
      }
      sourceTitle = String(name.prefix(160))
      published = pack["published"] as? String
      for (index, entry) in entries.enumerated() {
        guard let label = entry["title"] as? String, !label.isEmpty, let text = entry["text"] as? String, !text.isEmpty else {
          throw mediaError("Each knowledge pack entry needs a title and text.")
        }
        pages.append(["locator": "\(index + 1). \(String(label.prefix(72)))", "text": text])
      }
    } else if mime != "text/plain", data.starts(with: Data("%PDF-".utf8)) {
      guard let pdf = PDFDocument(data: data), !pdf.isLocked else { throw mediaError("This PDF cannot be opened.") }
      var budget = 400000
      var scannedPages = 0
      for index in 0..<min(pdf.pageCount, 120) {
        guard let page = pdf.page(at: index) else { continue }
        var extracted = page.string ?? ""
        if extracted.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, scannedPages < 8 {
          scannedPages += 1
          let box = page.bounds(for: .mediaBox)
          if box.width > 0, box.height > 0, box.width.isFinite, box.height.isFinite {
            let scale = 1440 / max(box.width, box.height)
            if let image = page.thumbnail(of: CGSize(width: max(1, box.width * scale),
                height: max(1, box.height * scale)), for: .mediaBox).cgImage {
              extracted = (try? recognize(image)) ?? ""
            }
          }
        }
        let text = String(extracted.prefix(budget))
        budget -= text.count
        pages.append(["locator": "Page \(index + 1)", "text": text])
        if budget == 0 { break }
      }
    } else if mime == nil, let source = CGImageSourceCreateWithData(data as CFData, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: 1920,
              ] as CFDictionary) {
      pages = [["locator": "Image text", "text": try recognize(image)]]
    } else {
      let suffix = (title as NSString).pathExtension.lowercased()
      let knownText = suffix == "txt" || suffix == "md" || suffix == "markdown"
      guard mime != "text/html", knownText || mime == "text/plain" || mime == "text/markdown",
            let text = String(data: data, encoding: .utf8), !text.contains("\0") else {
        throw mediaError("Choose a UTF-8 TXT, Markdown, PDF or image file.")
      }
      pages = [["locator": "Text", "text": String(text.prefix(400000))]]
    }
    let path = FileManager.default.temporaryDirectory.appendingPathComponent("verdant-document-\(UUID().uuidString)")
    try data.write(to: path, options: .atomic)
    let hash = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    var result: [String: Any] = ["path": path.path, "title": sourceTitle, "sha256": hash, "pages": pages]
    if let published = published { result["published"] = published }
    return result
  }

  private func recognize(_ image: CGImage) throws -> String {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    try VNImageRequestHandler(cgImage: image).perform([request])
    return request.results?.compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n") ?? ""
  }

  private static weak var activeWaveView: UIView?

  @objc(triggerHaptic:)
  func triggerHaptic(_ kind: String) {
    DispatchQueue.main.async {
      switch kind {
      case "light":
        let gen = UIImpactFeedbackGenerator(style: .light)
        gen.prepare()
        gen.impactOccurred()
      case "medium":
        let gen = UIImpactFeedbackGenerator(style: .medium)
        gen.prepare()
        gen.impactOccurred()
      default:
        let gen = UISelectionFeedbackGenerator()
        gen.prepare()
        gen.selectionChanged()
      }
    }
  }

  @objc(prepareThemeWave:reject:)
  func prepareThemeWave(_ resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
    DispatchQueue.main.async {
      if let existing = Self.activeWaveView {
        existing.layer.removeAllAnimations()
        existing.removeFromSuperview()
        Self.activeWaveView = nil
      }
      if UIAccessibility.isReduceMotionEnabled || ProcessInfo.processInfo.isLowPowerModeEnabled {
        resolve(false)
        return
      }
      guard let window = UIApplication.shared.connectedScenes
        .compactMap({ $0 as? UIWindowScene })
        .flatMap({ $0.windows })
        .first(where: { $0.isKeyWindow }),
        let snapshot = window.snapshotView(afterScreenUpdates: false) else {
        resolve(false)
        return
      }
      snapshot.frame = window.bounds
      snapshot.isUserInteractionEnabled = false
      window.addSubview(snapshot)
      Self.activeWaveView = snapshot
      resolve(true)
    }
  }

  @objc(runThemeWave:y:durationMs:resolve:reject:)
  func runThemeWave(_ x: Double, y: Double, durationMs: Double,
                    resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
    DispatchQueue.main.async {
      guard let snapshot = Self.activeWaveView else {
        resolve(false)
        return
      }
      let bounds = snapshot.bounds
      let origin = CGPoint(
        x: x >= 0 ? CGFloat(x) : bounds.midX,
        y: y >= 0 ? CGFloat(y) : bounds.midY
      )
      let maxRadius = hypot(max(origin.x, bounds.width - origin.x), max(origin.y, bounds.height - origin.y)) + 24

      let startPath = UIBezierPath(rect: bounds)
      startPath.append(UIBezierPath(arcCenter: origin, radius: 1, startAngle: 0, endAngle: .pi * 2, clockwise: true))

      let endPath = UIBezierPath(rect: bounds)
      endPath.append(UIBezierPath(arcCenter: origin, radius: maxRadius, startAngle: 0, endAngle: .pi * 2, clockwise: true))

      let mask = CAShapeLayer()
      mask.fillRule = .evenOdd
      mask.path = endPath.cgPath
      snapshot.layer.mask = mask

      let duration = max(0.18, min(0.65, durationMs / 1000.0))
      let cleanup = {
        if Self.activeWaveView === snapshot {
          snapshot.layer.removeAllAnimations()
          snapshot.removeFromSuperview()
          Self.activeWaveView = nil
        }
      }

      CATransaction.begin()
      CATransaction.setCompletionBlock {
        cleanup()
        resolve(true)
      }
      let anim = CABasicAnimation(keyPath: "path")
      anim.fromValue = startPath.cgPath
      anim.toValue = endPath.cgPath
      anim.duration = duration
      anim.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1, 0.36, 1)
      anim.fillMode = .forwards
      anim.isRemovedOnCompletion = false
      mask.add(anim, forKey: "verdantThemeWave")
      CATransaction.commit()

      DispatchQueue.main.asyncAfter(deadline: .now() + duration + 0.15) {
        cleanup()
      }
    }
  }
}

@objc(VerdantSymbolViewManager)
final class VerdantSymbolViewManager: RCTViewManager {
  override static func requiresMainQueueSetup() -> Bool { true }
  override func view() -> UIView! { VerdantSymbolUIView(frame: .zero) }
}

private final class VerdantSymbolUIView: UIImageView {
  @objc var symbolName: String = "circle" { didSet { refresh() } }
  @objc var symbolColor: UIColor = .label { didSet { refresh() } }
  @objc var pointSize: CGFloat = 18 { didSet { refresh() } }
  @objc var weight: String = "regular" { didSet { refresh() } }

  override init(frame: CGRect) {
    super.init(frame: frame)
    contentMode = .scaleAspectFit
    isUserInteractionEnabled = false
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  private func refresh() {
    let symbolWeight: UIImage.SymbolWeight = weight == "semibold" ? .semibold : weight == "medium" ? .medium : .regular
    let config = UIImage.SymbolConfiguration(pointSize: pointSize, weight: symbolWeight)
    image = UIImage(systemName: symbolName, withConfiguration: config)?.withRenderingMode(.alwaysTemplate)
    tintColor = symbolColor
  }
}

@objc(VerdantMarkViewManager)
final class VerdantMarkViewManager: RCTViewManager {
  override static func requiresMainQueueSetup() -> Bool { true }
  override func view() -> UIView! { VerdantSplitFolioView(frame: .zero) }
}

private final class VerdantSplitFolioView: UIView {
  private let leftLayer = CAShapeLayer()
  private let rightLayer = CAShapeLayer()

  @objc var primaryColor: UIColor = .label { didSet { leftLayer.fillColor = primaryColor.cgColor } }
  @objc var secondaryColor: UIColor = .systemGreen { didSet { rightLayer.fillColor = secondaryColor.cgColor } }

  override init(frame: CGRect) {
    super.init(frame: frame)
    isOpaque = false
    isUserInteractionEnabled = false
    layer.addSublayer(leftLayer)
    layer.addSublayer(rightLayer)
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  override func layoutSubviews() {
    super.layoutSubviews()
    let s = min(bounds.width, bounds.height) / 100.0
    func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: x * s, y: y * s) }

    let left = UIBezierPath()
    left.move(to: pt(21, 30))
    left.addCurve(to: pt(49, 73), controlPoint1: pt(31, 41), controlPoint2: pt(41, 56))
    left.addCurve(to: pt(29, 25), controlPoint1: pt(48.5, 57), controlPoint2: pt(42, 41))
    left.addCurve(to: pt(21, 30), controlPoint1: pt(24, 27), controlPoint2: pt(22, 28.5))
    left.close()
    leftLayer.path = left.cgPath
    leftLayer.fillColor = primaryColor.cgColor

    let right = UIBezierPath()
    right.move(to: pt(51.5, 65))
    right.addCurve(to: pt(80, 26), controlPoint1: pt(56, 48), controlPoint2: pt(67, 34))
    right.addCurve(to: pt(53.5, 70), controlPoint1: pt(76, 43), controlPoint2: pt(67, 57))
    right.addCurve(to: pt(51.5, 65), controlPoint1: pt(52, 68), controlPoint2: pt(51.6, 66.5))
    right.close()
    rightLayer.path = right.cgPath
    rightLayer.fillColor = secondaryColor.cgColor
  }
}

@objc(VerdantGlassViewManager)
final class VerdantGlassViewManager: RCTViewManager {
  override static func requiresMainQueueSetup() -> Bool { true }
  override func view() -> UIView! { VerdantMaterialView(frame: .zero) }
}

private final class VerdantMaterialView: UIView {
  private var effectView: UIVisualEffectView?

  @objc var material: String = "frosted" { didSet { refresh() } }
  @objc var intensity: String = "subtle" { didSet { refresh() } }
  @objc var isDark: Bool = false { didSet { refresh() } }
  @objc var cornerRadius: CGFloat = 0 {
    didSet {
      layer.cornerRadius = cornerRadius
      layer.cornerCurve = .continuous
      effectView?.layer.cornerRadius = cornerRadius
      effectView?.layer.cornerCurve = .continuous
    }
  }
  @objc var fallbackColor: UIColor = .clear { didSet { refresh() } }
  @objc var glassTint: UIColor? { didSet { refresh() } }
  @objc var interactive: Bool = false { didSet { refresh() } }
  @objc var grouped: Bool = false { didSet { refresh() } }

  override init(frame: CGRect) {
    super.init(frame: frame)
    clipsToBounds = true
    layer.cornerCurve = .continuous
    isUserInteractionEnabled = false
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(refresh),
      name: UIAccessibility.reduceTransparencyStatusDidChangeNotification,
      object: nil
    )
    refresh()
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  deinit {
    NotificationCenter.default.removeObserver(self)
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window != nil {
      refresh()
      setNeedsLayout()
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    effectView?.frame = bounds
  }

  @objc private func refresh() {
    alpha = 1
    overrideUserInterfaceStyle = isDark ? .dark : .light
    if UIAccessibility.isReduceTransparencyEnabled || material == "solid" {
      effectView?.removeFromSuperview()
      effectView = nil
      backgroundColor = fallbackColor
      return
    }
    backgroundColor = .clear
    let effect: UIVisualEffect
    #if compiler(>=6.2)
    if material == "glass", #available(iOS 26.0, *) {
      let glass = UIGlassEffect(style: .regular)
      glass.isInteractive = interactive
      if intensity == "overlay", let tint = glassTint {
        glass.tintColor = tint.withAlphaComponent(isDark ? 0.56 : 0.70)
      } else {
        glass.tintColor = nil
      }
      effect = glass
    } else if material == "glass" {
      effect = UIBlurEffect(style: intensity == "overlay"
        ? (isDark ? .systemMaterialDark : .systemMaterialLight)
        : (isDark ? .systemUltraThinMaterialDark : .systemUltraThinMaterialLight))
    } else {
      effect = UIBlurEffect(style: intensity == "overlay"
        ? (isDark ? .systemThickMaterialDark : .systemThickMaterialLight)
        : (isDark ? .systemChromeMaterialDark : .systemChromeMaterialLight))
    }
    #else
    if material == "glass" {
      effect = UIBlurEffect(style: intensity == "overlay"
        ? (isDark ? .systemMaterialDark : .systemMaterialLight)
        : (isDark ? .systemUltraThinMaterialDark : .systemUltraThinMaterialLight))
    } else {
      effect = UIBlurEffect(style: intensity == "overlay"
        ? (isDark ? .systemThickMaterialDark : .systemThickMaterialLight)
        : (isDark ? .systemChromeMaterialDark : .systemChromeMaterialLight))
    }
    #endif

    if let existing = effectView {
      existing.alpha = 1
      existing.overrideUserInterfaceStyle = isDark ? .dark : .light
      existing.effect = effect
      existing.layer.cornerRadius = cornerRadius
      existing.layer.cornerCurve = .continuous
    } else {
      let blur = UIVisualEffectView(effect: effect)
      blur.alpha = 1
      blur.overrideUserInterfaceStyle = isDark ? .dark : .light
      blur.frame = bounds
      blur.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      blur.clipsToBounds = true
      blur.layer.cornerRadius = cornerRadius
      blur.layer.cornerCurve = .continuous
      blur.isUserInteractionEnabled = false
      insertSubview(blur, at: 0)
      effectView = blur
    }
  }
}
